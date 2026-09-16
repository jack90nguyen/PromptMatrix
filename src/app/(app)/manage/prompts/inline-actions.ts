"use server";

import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/current-user";
import { categorySchema, tagSchema } from "@/lib/schemas";
import { slugify } from "@/lib/slug";

export type InlineOption = { id: string; name: string };

export type InlineResult =
  | { ok: true; items: InlineOption[] }
  | { ok: false; error: string };

/**
 * Create a category without leaving the prompt form. The row is persisted
 * immediately, so an abandoned prompt can leave an empty category behind -
 * harmless, and deletable from the Categories screen.
 */
export async function createCategoryInline(name: string): Promise<InlineResult> {
  await requireUser();

  const parsed = categorySchema.safeParse({ name, description: "", sortOrder: 0 });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid name" };
  }

  const slug = slugify(parsed.data.name);
  if (!slug) return { ok: false, error: "Name must contain letters or digits" };

  const existing = await prisma.category.findFirst({
    where: { OR: [{ name: parsed.data.name }, { slug }] },
    select: { id: true, name: true },
  });
  if (existing) return { ok: false, error: `"${existing.name}" already exists` };

  const category = await prisma.category.create({
    data: { name: parsed.data.name, slug },
    select: { id: true, name: true },
  });
  return { ok: true, items: [category] };
}

/**
 * Create tags from one comma-separated line, so a batch can be pasted in.
 * Names that already exist are reused rather than rejected - the caller
 * selects everything that comes back, and a batch with one familiar name in
 * it should not fail as a whole.
 */
export async function createTagsInline(input: string): Promise<InlineResult> {
  await requireUser();

  const wanted: { name: string; slug: string }[] = [];
  const seen = new Set<string>();

  for (const raw of input.split(",")) {
    const parsed = tagSchema.safeParse({ name: raw });
    if (!parsed.success) {
      // Blank segments come from a trailing or doubled comma; ignore those and
      // only report a name that is genuinely unusable.
      if (raw.trim() === "") continue;
      return { ok: false, error: `"${raw.trim()}": ${parsed.error.issues[0]?.message}` };
    }

    const name = parsed.data.name;
    const slug = slugify(name);
    if (!slug) return { ok: false, error: `"${name}" must contain letters or digits` };
    if (seen.has(slug)) continue;

    seen.add(slug);
    wanted.push({ name, slug });
  }

  if (wanted.length === 0) return { ok: false, error: "Name is required" };

  const existing = await prisma.tag.findMany({
    where: { OR: [{ slug: { in: wanted.map((t) => t.slug) } }, { name: { in: wanted.map((t) => t.name) } }] },
    select: { id: true, name: true, slug: true },
  });
  const bySlug = new Map(existing.map((tag) => [tag.slug, tag]));
  const byName = new Map(existing.map((tag) => [tag.name, tag]));

  const missing = wanted.filter((tag) => !bySlug.has(tag.slug) && !byName.has(tag.name));
  if (missing.length > 0) {
    await prisma.tag.createMany({ data: missing, skipDuplicates: true });
    const created = await prisma.tag.findMany({
      where: { slug: { in: missing.map((tag) => tag.slug) } },
      select: { id: true, name: true, slug: true },
    });
    for (const tag of created) bySlug.set(tag.slug, tag);
  }

  // Ordered the way they were typed, so the form selects them predictably.
  const items = wanted
    .map((tag) => bySlug.get(tag.slug) ?? byName.get(tag.name))
    .filter((tag): tag is { id: string; name: string; slug: string } => Boolean(tag))
    .map(({ id, name }) => ({ id, name }));

  return { ok: true, items };
}
