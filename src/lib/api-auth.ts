import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { hashKey } from "@/lib/api-key";

export function fail(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status });
}

/** Query string first, since that is how most no-code callers pass it. */
function readKey(request: NextRequest): string | null {
  const fromQuery = request.nextUrl.searchParams.get("key");
  if (fromQuery) return fromQuery;

  const header = request.headers.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();

  return null;
}

/**
 * Every `/api` route sits outside the session proxy, so each one checks the
 * key itself. Returns the key id, or the 401 response to send back.
 */
export async function authenticate(
  request: NextRequest,
): Promise<{ keyId: string } | { response: NextResponse }> {
  const presented = readKey(request);
  if (!presented) return { response: fail(401, "Missing API key") };

  const apiKey = await prisma.apiKey.findFirst({
    where: { keyHash: hashKey(presented), isActive: true },
    select: { id: true },
  });
  if (!apiKey) return { response: fail(401, "Invalid or revoked API key") };

  return { keyId: apiKey.id };
}

/** Best effort: a failed bookkeeping write must not fail the request. */
export function markUsed(keyId: string): void {
  prisma.apiKey
    .update({ where: { id: keyId }, data: { lastUsedAt: new Date() } })
    .catch(() => undefined);
}
