import { NextResponse } from "next/server";
import { createSession } from "@/lib/chat";
import { readBody } from "@/lib/http";

export async function POST(req: Request) {
  const { gender } = await readBody(req);
  if (gender !== "man" && gender !== "woman") {
    return NextResponse.json({ error: "gender must be 'man' or 'woman'" }, { status: 400 });
  }
  return NextResponse.json(await createSession(gender));
}
