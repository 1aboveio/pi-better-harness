import { parentPort, workerData } from "node:worker_threads";
import { isStoreError, openStore, type SupervisorReviewAction, type SupervisorReviewRef } from "../../index.ts";

const { path, gate, ref, action } = workerData as {
    path: string;
    gate: Int32Array;
    ref: SupervisorReviewRef;
    action: SupervisorReviewAction;
};
const store = openStore({ path });
try {
    parentPort!.postMessage("ready");
    Atomics.wait(gate, 0, 0);
    try {
        const record = store.supervisorReviews().decide(ref, action);
        parentPort!.postMessage({ delivery: record.delivery });
    } catch (error) {
        if (!isStoreError(error)) throw error;
        parentPort!.postMessage({ code: error.code, message: error.message });
    }
} finally {
    store.close();
}
