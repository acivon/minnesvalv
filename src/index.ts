import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
	BOK,
	INDEX,
	hittaFil,
	lasText,
	listaFiler,
	plockaAvsnitt,
	skapaOmSaknas,
	sok,
	spara,
} from "./valv";

/**
 * Minnesvalvet: en MCP-server framför kundens rådata i R2.
 * Verktyg: sok (sök i rådatan), las (läs en fil eller ett avsnitt), spara (ny källfil via registret).
 *
 * Bindningar/hemligheter (se README-sv.md):
 * - VALV          R2-bucket med valvets filer (obligatorisk)
 * - VALV_NYCKEL   hemlighet; när den är satt krävs nyckeln för /mcp (valfri men starkt rekommenderad)
 * - ADMIN_NYCKEL  hemlighet; krävs för engångsuppladdningen POST /admin/seed (valfri)
 */
interface ValvEnv {
	VALV: R2Bucket;
	VALV_NYCKEL?: string;
	ADMIN_NYCKEL?: string;
}

function text(t: string) {
	return { content: [{ type: "text" as const, text: t }] };
}

function createServer(env: ValvEnv) {
	const server = new McpServer({
		name: "Minnesvalv",
		version: "1.0.0",
	});

	server.registerTool(
		"sok",
		{
			title: "Sök i minnesvalvet",
			description:
				"Söker direkt i valvets rådata (de skrivskyddade källfilerna) och returnerar ordagranna utdrag med filnamn och tidsstämpel. " +
				"Version 1 är ord-/fritextsökning (skiftlägesokänslig, å/ä/ö matchar a/o). Semantisk sökning kommer i steg 2. " +
				"Sätt medBokOchIndex=true för att även söka i boken (HUVUDFIL.md) och indexet.",
			inputSchema: z.object({
				fraga: z.string().min(1).describe("Vad du letar efter, t.ex. 'hosting Railway' eller 'varför idén finns'"),
				medBokOchIndex: z.boolean().optional().describe("Sök även i boken och indexet (standard: nej, bara källfilerna)"),
				max: z.number().int().min(1).max(25).optional().describe("Max antal träffar (standard 8)"),
			}),
			annotations: { readOnlyHint: true },
		},
		async ({ fraga, medBokOchIndex, max }) => {
			const traffar = await sok(env.VALV, fraga, { medBokOchIndex, max });
			if (traffar.length === 0) {
				return text(
					`Inga träffar för "${fraga}" i rådatan. Prova andra ord, eller använd verktyget las med "lista" för att se alla filer.`,
				);
			}
			const ut = traffar
				.map(
					(t, i) =>
						`${i + 1}. ${t.fil} (sparad ${t.sparad})\n` + t.utdrag.map((u) => `   > ${u}`).join("\n"),
				)
				.join("\n\n");
			return text(`Träffar för "${fraga}" (sökning direkt i rådatan):\n\n${ut}`);
		},
	);

	server.registerTool(
		"las",
		{
			title: "Läs ur minnesvalvet",
			description:
				"Läser en fil ordagrant ur valvet. fil kan vara ett källnummer ('13'), ett filnamn ('kalla-13-...md'), " +
				"'bok' (HUVUDFIL.md), 'index', 'register' eller 'lista' (visar alla filer). " +
				"avsnitt (valfritt) plockar ut ett avsnitt ur boken eller filen, t.ex. '8' för '## 8.' eller ett ord i rubriken.",
			inputSchema: z.object({
				fil: z.string().min(1).describe("Källnummer, filnamn, 'bok', 'index', 'register' eller 'lista'"),
				avsnitt: z.string().optional().describe("Avsnittsnummer eller rubrikord, t.ex. '8' eller 'hosting'"),
			}),
			annotations: { readOnlyHint: true },
		},
		async ({ fil, avsnitt }) => {
			if (["lista", "alla", "list"].includes(fil.trim().toLowerCase())) {
				const filer = await listaFiler(env.VALV);
				return text(filer.length ? `Filer i valvet:\n${filer.map((f) => `- ${f}`).join("\n")}` : "Valvet är tomt.");
			}
			const nyckel = await hittaFil(env.VALV, fil);
			if (!nyckel) return text(`Hittade ingen fil som matchar "${fil}". Använd fil="lista" för att se alla filer.`);
			const innehall = await lasText(env.VALV, nyckel);
			if (innehall === null) return text(`Filen ${nyckel} finns inte.`);
			if (avsnitt) {
				const del = plockaAvsnitt(innehall, avsnitt);
				return text(del ? `${nyckel}, avsnitt ${avsnitt}:\n\n${del}` : `Hittade inget avsnitt "${avsnitt}" i ${nyckel}.`);
			}
			return text(`${nyckel}:\n\n${innehall}`);
		},
	);

	server.registerTool(
		"spara",
		{
			title: "Spara i minnesvalvet",
			description:
				"Sparar ny rådata ordagrant som en ny, skrivskyddad källfil. Numret tas från register.md (högsta + 1). " +
				"Skapar kalla-NN-<titel>.md med tidsstämpel (svensk tid), lägger till en rad i registret, ett avsnitt i boken (HUVUDFIL.md) och en rad i indexet. " +
				"Skriver aldrig över något befintligt. Spara texten exakt som användaren sa den, utan att sammanfatta.",
			inputSchema: z.object({
				titel: z.string().min(1).max(120).describe("Kort rubrik, blir en del av filnamnet"),
				text: z.string().min(1).max(500_000).describe("Rådatan, ordagrant"),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async ({ titel, text: radata }) => {
			const r = await spara(env.VALV, titel, radata);
			return text(
				`Sparat som källa ${String(r.nr).padStart(2, "0")}: ${r.fil} (${r.sparad}). ` +
					`Registret, boken (${BOK}) och indexet (${INDEX}) är uppdaterade. Inget befintligt skrevs över.`,
			);
		},
	);

	return server;
}

// ---------- Åtkomstskydd ----------

/** Jämför strängar utan tidsläckage. */
function lika(a: string, b: string): boolean {
	const ea = new TextEncoder().encode(a);
	const eb = new TextEncoder().encode(b);
	if (ea.length !== eb.length) return false;
	let diff = 0;
	for (let i = 0; i < ea.length; i++) diff |= ea[i]! ^ eb[i]!;
	return diff === 0;
}

function bearer(request: Request): string | null {
	const h = request.headers.get("Authorization") ?? "";
	const m = h.match(/^Bearer\s+(.+)$/i);
	return m ? m[1]!.trim() : null;
}

/**
 * Nyckeln kan skickas på tre sätt (det som klienten klarar):
 *   1. i adressen:  https://.../mcp/<nyckel>      (fungerar i alla klienter, även Grok-appen)
 *   2. som query:   https://.../mcp?key=<nyckel>
 *   3. som header:  Authorization: Bearer <nyckel>
 * Är VALV_NYCKEL inte satt är servern öppen (som mallen), så att en befintlig koppling inte bryts.
 */
function kontrolleraMcp(request: Request, env: ValvEnv): { ok: true; request: Request } | { ok: false } {
	const url = new URL(request.url);
	let givenNyckel: string | null = bearer(request) ?? url.searchParams.get("key");
	const vagMed = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
	if (vagMed) givenNyckel = decodeURIComponent(vagMed[1]!);

	if (env.VALV_NYCKEL) {
		if (!givenNyckel || !lika(givenNyckel, env.VALV_NYCKEL)) return { ok: false };
	}
	if (vagMed || url.searchParams.has("key")) {
		url.pathname = "/mcp";
		url.searchParams.delete("key");
		return { ok: true, request: new Request(url.toString(), request) };
	}
	return { ok: true, request };
}

// ---------- Engångsuppladdning (seed) ----------

const TILLATNA = /^(kalla-\d{2,}-[a-z0-9.-]+\.md|HUVUDFIL\.md|INDEX\.md|register\.md)$/;

/**
 * POST /admin/seed  med  Authorization: Bearer <ADMIN_NYCKEL>
 * Body: { "filer": { "kalla-01-version-1.0.md": "...", "HUVUDFIL.md": "...", ... } }
 * Skapar bara filer som SAKNAS. Befintliga filer hoppas över och skrivs aldrig över.
 */
async function seed(request: Request, env: ValvEnv): Promise<Response> {
	if (!env.ADMIN_NYCKEL) return new Response("Seed är avstängd (ADMIN_NYCKEL saknas).", { status: 404 });
	const nyckel = bearer(request);
	if (!nyckel || !lika(nyckel, env.ADMIN_NYCKEL)) return new Response("Obehörig", { status: 401 });
	let body: { filer?: Record<string, string> };
	try {
		body = await request.json();
	} catch {
		return new Response("Ogiltig JSON", { status: 400 });
	}
	const skapade: string[] = [];
	const hoppadeOver: string[] = [];
	const ogiltiga: string[] = [];
	for (const [namn, innehall] of Object.entries(body.filer ?? {})) {
		if (!TILLATNA.test(namn) || typeof innehall !== "string") {
			ogiltiga.push(namn);
			continue;
		}
		(await skapaOmSaknas(env.VALV, namn, innehall)) ? skapade.push(namn) : hoppadeOver.push(namn);
	}
	return Response.json({ skapade, hoppadeOver, ogiltiga });
}

// ---------- Worker ----------

export default {
	async fetch(request: Request, env: ValvEnv, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/admin/seed" && request.method === "POST") {
			return seed(request, env);
		}

		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			if (!env.VALV) {
				return new Response("R2-bindningen VALV saknas. Se README-sv.md.", { status: 500 });
			}
			const k = kontrolleraMcp(request, env);
			if (!k.ok) return new Response("Obehörig: fel eller saknad nyckel.", { status: 401 });
			const handler = createMcpHandler(() => createServer(env));
			return handler(k.request, env, ctx);
		}

		if (url.pathname === "/") {
			return new Response("Minnesvalv: MCP-endpoint på /mcp", { status: 200 });
		}
		return new Response("Hittades inte", { status: 404 });
	},
} satisfies ExportedHandler<ValvEnv>;

