import { NextResponse } from "next/server";
import { next } from "@/lib/chat";
import { withUser } from "@/lib/http";

export const POST = (req: Request) => withUser(req, async (user) => NextResponse.json(await next(user)));
