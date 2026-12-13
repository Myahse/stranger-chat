import { NextResponse } from "next/server";
import { send } from "@/lib/chat";
import { withUser } from "@/lib/http";

export const POST = (req: Request) =>
  withUser(req, async (user, body) => {
    const result = await send(user, body.body);
    return NextResponse.json(result, { status: result.ok ? 200 : 409 });
  });
