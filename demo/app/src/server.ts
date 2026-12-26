import { Queue } from "bullmq";
import express from "express";
import { Pool } from "pg";

const db = new Pool({ connectionString: process.env.DATABASE_URL });
const reports = new Pool({ connectionString: process.env.REPORTS_URL });
const emails = new Queue("emails", { connection: { url: process.env.REDIS_URL } });

const app = express();
app.get("/orders", async (_req, res) => res.json((await db.query("select * from orders")).rows));
app.get("/sales", async (_req, res) => res.json((await reports.query("select * from sales")).rows));
app.post("/orders/:id/receipt", async (req, res) => res.json(await emails.add("receipt", { order: req.params.id })));
app.listen(process.env.PORT ?? 3000);
