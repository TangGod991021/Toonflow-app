import { Router } from "express";
import { clearPriceSchema } from "../../../priceConfig";
import { validateFields } from "@toonflow/multi-tenant-scaffold/host/lib/middleware";
import { success } from "@toonflow/multi-tenant-scaffold/host/lib/responseFormat";
import { clearModelPrice } from "../../index";

export default Router().post("/", validateFields(clearPriceSchema.shape), async (req, res) => {
  res.set("Cache-Control", "no-store").json(success(await clearModelPrice(req, req.body)));
});
