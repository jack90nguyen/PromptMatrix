import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { authenticate, markUsed } from "@/lib/api-auth";

export type TagsResponse = {
  tags: Array<{
    slug: string;
    name: string;
    /** Active prompts only - inactive ones never reach the API. */
    promptCount: number;
  }>;
};

export async function GET(request: NextRequest) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const tags = await prisma.tag.findMany({
    orderBy: { name: "asc" },
    select: {
      slug: true,
      name: true,
      _count: { select: { prompts: { where: { isActive: true } } } },
    },
  });

  markUsed(auth.keyId);

  const body: TagsResponse = {
    tags: tags.map(({ _count, ...tag }) => ({ ...tag, promptCount: _count.prompts })),
  };
  return NextResponse.json(body);
}
