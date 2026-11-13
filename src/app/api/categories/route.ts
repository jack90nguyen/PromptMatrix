import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { authenticate, markUsed } from "@/lib/api-auth";

export type CategoriesResponse = {
  categories: Array<{
    slug: string;
    name: string;
    description: string | null;
    /** Active prompts only - inactive ones never reach the API. */
    promptCount: number;
  }>;
};

export async function GET(request: NextRequest) {
  const auth = await authenticate(request);
  if ("response" in auth) return auth.response;

  const categories = await prisma.category.findMany({
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: {
      slug: true,
      name: true,
      description: true,
      _count: { select: { prompts: { where: { isActive: true } } } },
    },
  });

  markUsed(auth.keyId);

  const body: CategoriesResponse = {
    categories: categories.map(({ _count, ...category }) => ({
      ...category,
      promptCount: _count.prompts,
    })),
  };
  return NextResponse.json(body);
}
