import { verifyBearer } from "@/lib/reading-order/auth";
import { handleReadingOrder } from "@/lib/reading-order/handler";
import { callModel } from "@/lib/reading-order/model";
import { claimSlot } from "@/lib/reading-order/quota";

export const dynamic = "force-dynamic";
// The model call's timeout plus the session check (SESSION_CHECK_TIMEOUT_MS) and the slot claim (QUOTA_CHECK_TIMEOUT_MS) must fit in the 60 s Vercel Hobby allows.
export const maxDuration = 60;

const handle = (req: Request) =>
  handleReadingOrder(req, { env: process.env, verifyBearer, callModel, claimSlot, now: Date.now });

export const GET = handle;
export const POST = handle;
