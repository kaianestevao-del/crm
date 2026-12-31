import { Queue, Worker } from "bullmq";
import { QUEUE_AD_EVENTS } from "@crm/shared";
import { createRedisClient } from "../redis";
import { sweepAdEvents } from "./ad-events";

export function createAdEventsWorker() {
  return new Worker(QUEUE_AD_EVENTS, async () => sweepAdEvents(), { connection: createRedisClient(), concurrency: 1 });
}

// Same fixed-id repeatable job as the daily backup: safe to register on every restart.
export async function scheduleAdEvents() {
  const queue = new Queue(QUEUE_AD_EVENTS, { connection: createRedisClient() });
  await queue.add(
    "sweep",
    {},
    { repeat: { every: 60_000 }, jobId: "ad-events-sweep", removeOnComplete: true, removeOnFail: 20 },
  );
}
