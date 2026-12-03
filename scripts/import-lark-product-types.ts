/**
 * Imports the product database from Lark Base into the prompt library.
 *
 *   npx tsx scripts/import-lark-product-types.ts --dry-run
 *   npx tsx scripts/import-lark-product-types.ts
 *
 * Source: base LpPFbexdLacQpysDM1QuGV4FtSe, table tblUOm10WjUtapIJ, view
 * vewmgGeAae. Read as the signed-in Lark user: the bot cannot see this table.
 * Mapping: "Product Type" -> a single tag, "Product Type-Text" -> title
 * (falls back to Product Type when empty), "Product Database" -> body,
 * everything into the "Product Type" category, created on first run.
 *
 * Rows sharing a title become one prompt; the first row in view order wins.
 *
 * Re-runnable: scripts/data/lark-product-types.json maps every Lark record id
 * to the prompt it produced. A second run finds prompts through that map
 * first and by (category, title) second, so a title renamed in Lark updates
 * the existing prompt instead of creating a new one. Nothing is written back
 * to Lark - the CLI is only read from.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { slugify } from "../src/lib/slug";

const BASE_TOKEN = "LpPFbexdLacQpysDM1QuGV4FtSe";
const TABLE_ID = "tblUOm10WjUtapIJ";
const VIEW_ID = "vewmgGeAae";
const CATEGORY_NAME = "Product Type";
const SORT_STEP = 10;
const PAGE_SIZE = 200;
const MAP_FILE = join(__dirname, "data", "lark-product-types.json");

const FIELDS = ["Product Type", "Product Type-Text", "Product Database"] as const;

type LarkRow = {
  recordId: string;
  type: string;
  title: string;
  body: string;
};

/** Rows that share a title, collapsed into the one prompt they produce. */
type Group = {
  title: string;
  type: string;
  body: string;
  recordIds: string[];
};

type MapFile = {
  source: { baseToken: string; tableId: string; viewId: string };
  importedAt: string;
  records: Array<{ recordId: string; promptId: string; title: string; tag: string }>;
};

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A single-select cell arrives as `["Mug"]`. */
function option(value: unknown): string {
  return Array.isArray(value) ? text(value[0]) : "";
}

function fetchPage(offset: number) {
  const args = [
    "base",
    "+record-list",
    "--base-token",
    BASE_TOKEN,
    "--table-id",
    TABLE_ID,
    "--view-id",
    VIEW_ID,
    "--as",
    "user",
    "--format",
    "json",
    "--limit",
    String(PAGE_SIZE),
    "--offset",
    String(offset),
    ...FIELDS.flatMap((field) => ["--field-id", field]),
  ];
  const raw = execFileSync("lark-cli", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const parsed = JSON.parse(raw) as {
    ok: boolean;
    error?: unknown;
    data: { data: unknown[][]; fields: string[]; record_id_list: string[]; has_more: boolean };
  };
  if (!parsed.ok) throw new Error(`lark-cli failed: ${JSON.stringify(parsed.error)}`);
  return parsed.data;
}

function fetchRows(): LarkRow[] {
  const rows: LarkRow[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, fields, record_id_list, has_more } = fetchPage(offset);

    const index = (name: string) => {
      const at = fields.indexOf(name);
      if (at < 0) throw new Error(`Lark view has no field "${name}"`);
      return at;
    };
    const [iType, iTitle, iBody] = FIELDS.map(index);

    data.forEach((row, position) => {
      const type = option(row[iType!]);
      rows.push({
        recordId: record_id_list[position]!,
        type,
        title: text(row[iTitle!]) || type,
        body: text(row[iBody!]),
      });
    });

    if (!has_more) return rows;
  }
}

function groupByTitle(rows: LarkRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const group = groups.get(row.title);
    if (group) {
      group.recordIds.push(row.recordId);
      continue;
    }
    groups.set(row.title, { title: row.title, type: row.type, body: row.body, recordIds: [row.recordId] });
  }
  return [...groups.values()];
}

function readMap(): Map<string, string> {
  if (!existsSync(MAP_FILE)) return new Map();
  const file = JSON.parse(readFileSync(MAP_FILE, "utf8")) as MapFile;
  return new Map(file.records.map((record) => [record.recordId, record.promptId]));
}

function writeMap(groups: Group[], promptIdByTitle: Map<string, string>): void {
  const file: MapFile = {
    source: { baseToken: BASE_TOKEN, tableId: TABLE_ID, viewId: VIEW_ID },
    importedAt: new Date().toISOString(),
    records: groups.flatMap((group) =>
      group.recordIds.map((recordId) => ({
        recordId,
        promptId: promptIdByTitle.get(group.title)!,
        title: group.title,
        tag: group.type,
      })),
    ),
  };
  mkdirSync(dirname(MAP_FILE), { recursive: true });
  writeFileSync(MAP_FILE, `${JSON.stringify(file, null, 2)}\n`);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");

  const category = await prisma.category.findFirst({
    where: { name: CATEGORY_NAME },
    select: { id: true },
  });

  const rows = fetchRows();
  const usable = rows.filter((row) => row.title && row.body);
  const skipped = rows.filter((row) => !row.title || !row.body);
  const groups = groupByTitle(usable);
  const merged = groups.filter((group) => group.recordIds.length > 1);

  const types = [...new Set(groups.map((group) => group.type).filter(Boolean))].sort();
  const existingTags = await prisma.tag.findMany({ select: { id: true, name: true, slug: true } });
  const tagByName = new Map(existingTags.map((tag) => [tag.name, tag]));
  const tagBySlug = new Map(existingTags.map((tag) => [tag.slug, tag]));
  // A name that differs only in case or punctuation reuses the tag holding its slug.
  for (const type of types) {
    const sameSlug = tagBySlug.get(slugify(type));
    if (!tagByName.has(type) && sameSlug) tagByName.set(type, sameSlug);
  }
  const newTypes = types.filter((type) => !tagByName.has(type));

  const existingPrompts = category
    ? await prisma.prompt.findMany({ where: { categoryId: category.id }, select: { id: true, title: true } })
    : [];
  const liveIds = new Set(existingPrompts.map((prompt) => prompt.id));
  const promptByTitle = new Map(existingPrompts.map((prompt) => [prompt.title, prompt.id]));
  const promptByRecord = readMap();

  /** Record-id map first, so a title renamed in Lark still lands on its prompt. */
  const findPrompt = (group: Group): string | undefined => {
    for (const recordId of group.recordIds) {
      const id = promptByRecord.get(recordId);
      if (id && liveIds.has(id)) return id;
    }
    return promptByTitle.get(group.title);
  };
  const toUpdate = groups.filter((group) => findPrompt(group));
  const toCreate = groups.filter((group) => !findPrompt(group));

  const bodies = groups.map((group) => group.body.length).sort((a, b) => a - b);
  const titledFromType = usable.filter((row) => row.title === row.type);

  console.log(`source        : Lark base ${BASE_TOKEN} / ${TABLE_ID} / view ${VIEW_ID}`);
  console.log(`category      : ${CATEGORY_NAME}${category ? "" : "  (will be created)"}`);
  console.log(`rows in Lark  : ${rows.length}`);
  console.log(`skipped       : ${skipped.length}`);
  skipped.forEach((row) => console.log(`   ! ${row.recordId} - no title or no body`));
  console.log(`prompts       : ${groups.length}   (create ${toCreate.length}, update ${toUpdate.length})`);
  console.log(`merged titles : ${merged.length}`);
  merged.forEach((group) => console.log(`   = ${group.title}  <-  ${group.recordIds.join(", ")}`));
  console.log(`title = type  : ${titledFromType.length} rows`);
  console.log(`tags          : ${types.length} referenced, ${newTypes.length} new`);
  newTypes.slice(0, 10).forEach((type) => console.log(`   + ${type}  ->  ${slugify(type)}`));
  if (newTypes.length > 10) console.log(`   ... and ${newTypes.length - 10} more`);
  console.log(
    `body length   : min ${bodies[0]}, median ${bodies[Math.floor(bodies.length / 2)]}, max ${bodies.at(-1)}`,
  );
  console.log("\nfirst 2 prompts as they will be written:");
  groups.slice(0, 2).forEach((group, position) => {
    console.log(`\n--- #${position + 1} sortOrder=${(position + 1) * SORT_STEP} tag="${group.type}"`);
    console.log(`title: ${group.title}`);
    console.log(group.body.split("\n").slice(0, 6).join("\n"));
  });

  if (dryRun) {
    console.log("\n--dry-run: nothing written.");
    await prisma.$disconnect();
    return;
  }

  const categoryId =
    category?.id ??
    (
      await prisma.category.create({
        data: { name: CATEGORY_NAME, slug: slugify(CATEGORY_NAME) },
        select: { id: true },
      })
    ).id;

  for (const type of newTypes) {
    const tag = await prisma.tag.create({
      data: { name: type, slug: slugify(type) },
      select: { id: true, name: true, slug: true },
    });
    tagByName.set(tag.name, tag);
  }

  const promptIdByTitle = new Map<string, string>();
  let created = 0;
  let updated = 0;
  for (const [position, group] of groups.entries()) {
    const tagId = group.type ? tagByName.get(group.type)?.id : undefined;
    const data = {
      title: group.title,
      body: group.body,
      sortOrder: (position + 1) * SORT_STEP,
      isBase: false,
      isActive: true,
      categoryId,
    };
    const existingId = findPrompt(group);

    if (existingId) {
      await prisma.prompt.update({
        where: { id: existingId },
        data: { ...data, tags: { set: tagId ? [{ id: tagId }] : [] } },
      });
      promptIdByTitle.set(group.title, existingId);
      updated += 1;
    } else {
      const prompt = await prisma.prompt.create({
        data: { ...data, tags: { connect: tagId ? [{ id: tagId }] : [] } },
        select: { id: true },
      });
      promptIdByTitle.set(group.title, prompt.id);
      created += 1;
    }
  }

  writeMap(groups, promptIdByTitle);
  console.log(`\nwritten: ${created} created, ${updated} updated, ${newTypes.length} tags added`);
  console.log(`map     : ${MAP_FILE}`);
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});
