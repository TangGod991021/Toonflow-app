import { Router } from "express";
import { savePricePolicySchema } from "../../../priceConfig";
import { validateFields } from "@toonflow/multi-tenant-scaffold/host/lib/middleware";
import { success } from "@toonflow/multi-tenant-scaffold/host/lib/responseFormat";
import { getPricePolicy, savePricePolicy } from "../../index";

export default Router()
  .get("/", async (req, res) => {
    res.set("Cache-Control", "no-store").json(success(await getPricePolicy(req)));
  })
  .put("/", validateFields(savePricePolicySchema.shape), async (req, res) => {
    res.set("Cache-Control", "no-store").json(success(await savePricePolicy(req, req.body)));
  });
