import "server-only";
import { NextResponse } from "next/server";
import { authenticate, type User } from "./chat";

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

/** Parses the JSON body and checks the session it carries ({ id, token }). */
export async function withUser(
  req: Request,
  handler: (user: User, body: Record<string, unknown>) => Promise<Response>,
): Promise<Response> {
  const body = await readBody(req);
  const user = await authenticate(body.id, body.token);
  if (!user) return NextResponse.json({ error: "session" }, { status: 401 });
  return handler(user, body);
}
