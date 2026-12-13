// A timed-out GATT operation cannot be cancelled. Callers must disconnect
// instead of retrying it while the browser may still be processing it.
async function gattOperation(label, operation, timeout = 15000) {
    let timeoutId;
    console.log(`[BLE] ${label}: starting`);
    try {
        const deadline = new Promise((resolve, reject) => {
            timeoutId = setTimeout(() => {
                const error = new Error(`${label} timed out after ${timeout} ms`);
                error.name = 'TimeoutError';
                reject(error);
            }, timeout);
        });
        const result = await Promise.race([operation(), deadline]);
        console.log(`[BLE] ${label}: completed`);
        return result;
    } catch (error) {
        console.error(`[BLE] ${label}: failed`, error);
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

export { gattOperation };
