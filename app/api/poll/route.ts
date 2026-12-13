import { NextResponse } from "next/server";
import { poll } from "@/lib/chat";
import { withUser } from "@/lib/http";

export const POST = (req: Request) =>
  withUser(req, async (user, body) => {
    const after = Number.isSafeInteger(body.after) ? Number(body.after) : 0;
    return NextResponse.json(await poll(user.id, after));
  });
