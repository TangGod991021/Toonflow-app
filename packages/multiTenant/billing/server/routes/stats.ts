import { Router } from "express";
import { z } from "zod";
import { getGenerationStats } from "../index";
import { validateFields } from "@toonflow/multi-tenant-scaffold/host/lib/middleware";
import { success } from "@toonflow/multi-tenant-scaffold/host/lib/responseFormat";

export default Router().get("/", validateFields({
  granularity: z.enum(["day", "week", "month"]),
  start: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  end: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}, "query"), async (req, res) => {
  const result = await getGenerationStats(req, {
    granularity: req.query.granularity as "day" | "week" | "month",
    start: Number(req.query.start),
    end: Number(req.query.end),
  });
  res.set("Cache-Control", "no-store").json(success(result));
});
