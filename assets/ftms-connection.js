import { uuids } from '../dependencies/auuki/src/ble/web-ble.js';
import { indoorBikeData } from '../dependencies/auuki/src/ble/ftms/indoor-bike-data.js';
import { control as controlParser } from '../dependencies/auuki/src/ble/ftms/control-point.js';
import { gattOperation } from './gatt-operation.js';

// BullWatt owns the FTMS connection lifecycle and reuses Auuki's parsers.
export default function FTMSConnection(args = {}) {
    const device = args.device;
    const operationTimeout = args.operationTimeout ?? 15000;
    const isAndroid = /Android/i.test(globalThis.navigator?.userAgent ?? '');
    const notificationSetupDelay = args.notificationSetupDelay ?? (isAndroid ? 500 : 0);
    const notificationReconnects = args.notificationReconnects ?? (isAndroid ? 1 : 0);
    let status = 'disconnected';
    let started = false;
    let controller;
    let control;
    let writeQueue = Promise.resolve();
    let disconnectRequested = false;
    const characteristics = {};

    function isConnected() {
        return status !== 'disconnected' && device.gatt.connected;
    }

    function close(notify = false) {
        const wasActive = status !== 'disconnected';
        status = 'disconnected';
        started = false;
        controller?.abort();
        if (device.gatt.connected) device.gatt.disconnect();
        if (notify && wasActive) args.onDisconnect?.();
    }

    function onDisconnected() {
        close(true);
    }

    async function runOperation(label, operation) {
        if (!isConnected()) throw new Error('FTMS device is disconnected');
        return gattOperation(label, operation, operationTimeout);
    }

    async function discover(service, name, uuid) {
        return runOperation(`fitnessMachine: discover ${name} ${uuid}`, () => service.getCharacteristic(uuid));
    }

    async function subscribe(characteristic, name, handler) {
        const properties = characteristic.properties;
        console.log(`[BLE] ${name}: properties`, {
            notify: properties?.notify,
            indicate: properties?.indicate,
            read: properties?.read,
            write: properties?.write,
            writeWithoutResponse: properties?.writeWithoutResponse,
        });
        characteristic.addEventListener('characteristicvaluechanged', handler, { signal: controller.signal });
        // Android notification setup writes the CCCD. Leave a short pause after
        // discovery and between subscriptions before starting that operation.
        if (notificationSetupDelay > 0) {
            console.log(`[BLE] ${name}: settling before subscription (${notificationSetupDelay} ms)`);
            await wait(notificationSetupDelay);
        }
        try {
            await runOperation(`notifications ${name} ${characteristic.uuid}`, () => characteristic.startNotifications());
        } catch (error) {
            if (error.name === 'TimeoutError') error.notificationSubscriptionTimedOut = true;
            throw error;
        }
    }

    function write(value) {
        const method = typeof control.writeValueWithResponse === 'function' ? 'writeValueWithResponse' : 'writeValue';
        return runOperation(`write fitnessMachineControlPoint ${control.uuid}`, () => control[method](value));
    }

    function setPowerTarget(target) {
        const pending = writeQueue.then(async () => {
            if (!started || !isConnected()) return false;
            try {
                await write(controlParser.powerTarget.encode(target));
                return true;
            } catch (error) {
                console.error('[BLE] FTMS power target failed', error);
                // A failed write must not leave the session using stale resistance.
                close(true);
                return false;
            }
        });
        writeQueue = pending;
        return pending;
    }

    function wait(milliseconds) {
        return new Promise(resolve => setTimeout(resolve, milliseconds));
    }

    async function disconnectBeforeRetry() {
        let onClosed;
        const closed = device.gatt.connected ? new Promise(resolve => {
            onClosed = resolve;
            device.addEventListener('gattserverdisconnected', onClosed, { once: true });
        }) : Promise.resolve();
        try {
            await gattOperation('FTMS disconnect before retry', () => {
                close();
                return closed;
            }, operationTimeout);
        } finally {
            if (onClosed) device.removeEventListener('gattserverdisconnected', onClosed);
        }
    }

    async function initializeTrainer() {
        const server = await gattOperation('FTMS GATT connect', () => device.gatt.connect(), operationTimeout);
        const service = await runOperation('FTMS service discovery', () => server.getPrimaryService(uuids.fitnessMachine));
        const measurement = await discover(service, 'measurement', uuids.indoorBikeData);
        control = await discover(service, 'control', uuids.fitnessMachineControlPoint);
        characteristics.control = control;
        await subscribe(measurement, 'indoorBikeData', event => {
            args.onData?.(indoorBikeData.decode(event.target.value));
        });
        await subscribe(control, 'fitnessMachineControlPoint', event => {
            console.log('[BLE] FTMS control response:', controlParser.response.decode(event.target.value));
        });
        await write(controlParser.requestControl.encode());
        started = true;
        await args.onConnected?.();
        if (!isConnected()) throw new Error('FTMS device disconnected during initialization');
    }

    async function connect() {
        if (status !== 'disconnected') return false;
        disconnectRequested = false;
        for (let attempt = 0; attempt <= notificationReconnects; attempt++) {
            if (disconnectRequested) return false;
            status = 'connecting';
            controller = new AbortController();
            device.addEventListener('gattserverdisconnected', onDisconnected, { signal: controller.signal });
            try {
                await initializeTrainer();
                status = 'connected';
                return true;
            } catch (error) {
                // A timeout leaves the native operation in flight. Drop the GATT
                // connection and rediscover everything before attempting it again.
                if (!disconnectRequested && error.notificationSubscriptionTimedOut && attempt < notificationReconnects) {
                    console.warn('[BLE] Notification setup timed out: reconnecting with a fresh GATT session');
                    try {
                        await disconnectBeforeRetry();
                        if (disconnectRequested) return false;
                        status = 'connecting';
                        await wait(1000);
                        continue;
                    } catch (disconnectError) {
                        console.warn('[BLE] Cannot confirm disconnection; abandoning notification recovery', disconnectError);
                    }
                }
                close();
                console.error('[BLE] FTMS connection failed', error);
                args.onConnectFail?.(error);
                return false;
            }
        }
    }

    async function disconnect() {
        disconnectRequested = true;
        if (status === 'disconnected' || status === 'disconnecting') return;
        const shouldReset = started;
        started = false;
        status = 'disconnecting';
        try {
            await writeQueue;
            if (shouldReset && isConnected()) await write(controlParser.reset.encode());
        } catch (error) {
            console.warn('[BLE] FTMS reset failed during disconnect', error);
        } finally {
            close(true);
        }
    }

    return {
        connect,
        disconnect,
        isConnected,
        getName: () => device.name,
        getStatus: () => status,
        services: { trainer: { isStarted: () => started, characteristics, setPowerTarget } }
    };
}
