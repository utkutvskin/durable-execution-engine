import { parentPort, workerData } from "node:worker_threads";
import { startLatencyProxy, type LatencyProxyOptions } from "./latency-proxy.ts";

const proxy = await startLatencyProxy(workerData as LatencyProxyOptions);
parentPort?.postMessage(proxy.port);
