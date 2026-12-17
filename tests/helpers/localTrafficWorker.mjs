// Loopback only. Keep client-side connection setup off the API event loop.
import { parentPort, workerData } from "node:worker_threads";
const { tokens, stages } = workerData;
const stats = {}, failures = {};
const endpoints = workerData.edge ? {
  html: "http://127.0.0.1:29870/",
  unread: "http://127.0.0.1:29871/api/v1/notification/unread-count",
} : {
  html: "http://127.0.0.1:29869/",
  unread: "http://127.0.0.1:29867/api/v1/notification/unread-count",
};
async function request(kind, width, i) {
  const start = performance.now();
  const key = kind + width;
  try {
    const res = await fetch(endpoints[kind], {
      redirect: "error", signal: AbortSignal.timeout(10000),
      headers: kind === "html" ? {} : { Authorization: "Bearer " + tokens[i] },
    });
    const body = await res.text();
    if (!res.ok || !(kind === "html" ? body.includes("<html") : JSON.parse(body).unreadCount === 0)) {
      throw Object.assign(new Error(), { code: "HTTP_" + res.status });
    }
    (stats[key] ??= []).push(performance.now() - start);
  } catch (e) {
    const cause = key + "_" + (e.cause?.code ?? e.code ?? e.name);
    failures[cause] = (failures[cause] ?? 0) + 1;
  }
}
for (const [offset, count, width] of stages) {
  // Run independent waves. A slow HTML response must not stagger API traffic.
  for (const kind of Object.keys(endpoints)) {
    for (let j = 0; j < count; j += width) {
      await Promise.all(Array.from({ length: Math.min(width, count-j) },
        (_, index) => request(kind, width, offset+j+index)));
    }
  }
}
parentPort.postMessage({stats, failures});
