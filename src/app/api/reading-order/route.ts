import { verifyBearer } from "@/lib/reading-order/auth";
import { handleReadingOrder } from "@/lib/reading-order/handler";
import { callModel } from "@/lib/reading-order/model";

export const dynamic = "force-dynamic";
// One model call may take 50 s, the session check 3: Vercel Hobby allows 60.
export const maxDuration = 60;

const handle = (req: Request) =>
  handleReadingOrder(req, { env: process.env, verifyBearer, callModel, now: Date.now });

export const GET = handle;
export const POST = handle;
