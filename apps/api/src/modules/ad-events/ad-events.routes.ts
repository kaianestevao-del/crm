import { Router } from "express";
import { asyncHandler } from "../../utils/asyncHandler";
import { requireAuth } from "../../middleware/auth";
import { getAdEvents, retryAdEvents, updateAdEvents } from "./ad-events.controller";

export const adEventsRouter = Router();
adEventsRouter.use(requireAuth);

adEventsRouter.get("/", asyncHandler(getAdEvents));
adEventsRouter.patch("/", asyncHandler(updateAdEvents));
adEventsRouter.post("/retry", asyncHandler(retryAdEvents));
