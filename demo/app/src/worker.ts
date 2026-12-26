import { Worker } from "bullmq";

new Worker("emails", async (job) => console.log("Sending receipt for order", job.data.order), {
  connection: { url: process.env.REDIS_URL },
});
