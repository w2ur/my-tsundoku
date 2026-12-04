import { verifyBearer } from "@/lib/reading-order/auth";
import { handleReadingOrder } from "@/lib/reading-order/handler";
import { callModel } from "@/lib/reading-order/model";

export const dynamic = "force-dynamic";
// The model call's timeout plus SESSION_CHECK_TIMEOUT_MS must fit in the 60 s Vercel Hobby allows.
export const maxDuration = 60;

const handle = (req: Request) =>
  handleReadingOrder(req, { env: process.env, verifyBearer, callModel, now: Date.now });

export const GET = handle;
export const POST = handle;
