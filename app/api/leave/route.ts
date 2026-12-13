import { NextResponse } from "next/server";
import { leave } from "@/lib/chat";
import { withUser } from "@/lib/http";

// Also called with navigator.sendBeacon when the tab closes.
export const POST = (req: Request) =>
  withUser(req, async (user) => {
    await leave(user);
    return NextResponse.json({ ok: true });
  });
