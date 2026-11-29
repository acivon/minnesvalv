/**
 * Valvets lagring i Cloudflare R2.
 *
 * Regler (från valvets källor 03, 04, 09):
 * - Källfiler (kalla-NN-*.md) är skrivskyddade original. De skrivs EN gång och skrivs aldrig över.
 * - register.md är den enda sanningen om numreringen: nästa nummer = högsta nummer i registret + 1.
 * - Varje sparning: ny källfil + ny rad i registret + nytt tidsstämplat avsnitt i boken (HUVUDFIL.md)
 *   + ny rad i INDEX.md. Texten sparas ordagrant, ingen AI sammanfattar.
 * - Indexet är valfritt. Sökningen går direkt i rådatan.
 */

export const BOK = "HUVUDFIL.md";
export const INDEX = "INDEX.md";
export const REGISTER = "register.md";
/** Interna nummerreservationer; visas inte i lista/sök. */
export const RESERV = ".nummer/";
const KALLA_RE = /^kalla-(\d{2,})-[a-z0-9.-]+\.md$/;

// ---------- Tid (Europe/Stockholm) ----------

/** "2026-11-29 08:45 CET" i svensk tid. */
export function stockholmTid(d = new Date()): string {
	const parts = new Intl.DateTimeFormat("sv-SE", {
		timeZone: "Europe/Stockholm",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
		timeZoneName: "short",
	}).formatToParts(d);
	const p = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
	let zon = p("timeZoneName");
	if (!/^CES?T$/.test(zon)) {
		// Reserv: avgör sommartid via offset.
		zon = zon.includes("+2") ? "CEST" : "CET";
	}
	return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")} ${zon}`;
}

// ---------- Hjälpare ----------

/** Gör om en titel till en filnamnsdel: "Mitt första minne!" -> "mitt-forsta-minne". */
export function slugga(titel: string): string {
	const s = titel
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
	return s || "utan-titel";
}

/** Normaliserar för sökning: gemener, utan diakritiska tecken (så "sok" hittar "sök"). */
export function normalisera(s: string): string {
	return s
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "");
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export async function lasText(bucket: R2Bucket, nyckel: string): Promise<string | null> {
	const obj = await bucket.get(nyckel);
	return obj ? await obj.text() : null;
}

/** Skapar ett objekt bara om det INTE redan finns. Returnerar false om det fanns. */
export async function skapaOmSaknas(
	bucket: R2Bucket,
	nyckel: string,
	innehall: string,
): Promise<boolean> {
	if (await bucket.head(nyckel)) return false;
	const res = await bucket.put(nyckel, innehall, {
		// Villkorlig skrivning: misslyckas om objektet hunnit skapas av någon annan.
		onlyIf: new Headers({ "If-None-Match": "*" }),
		httpMetadata: { contentType: "text/markdown; charset=utf-8" },
	});
	return res !== null;
}

/**
 * Lägger till text i slutet av en levande fil (register, bok, index).
 * R2 saknar append, så vi läser, lägger till och skriver tillbaka med etag-villkor
 * (optimistisk låsning) och försöker igen vid krock. Inget befintligt innehåll tas bort.
 */
async function laggTill(
	bucket: R2Bucket,
	nyckel: string,
	andra: (gammal: string) => string,
	startInnehall: string,
): Promise<void> {
	for (let forsok = 0; forsok < 5; forsok++) {
		const obj = await bucket.get(nyckel);
		if (!obj) {
			const ok = await skapaOmSaknas(bucket, nyckel, andra(startInnehall));
			if (ok) return;
			continue;
		}
		const gammal = await obj.text();
		const ny = andra(gammal);
		if (!behallerAllt(gammal, ny)) throw new Error(`Vägrar ändra befintligt innehåll i ${nyckel}`);
		const res = await bucket.put(nyckel, ny, {
			onlyIf: { etagMatches: obj.etag },
			httpMetadata: { contentType: "text/markdown; charset=utf-8" },
		});
		if (res !== null) return;
	}
	throw new Error(`Kunde inte uppdatera ${nyckel} (för många samtidiga skrivningar). Försök igen.`);
}

/**
 * Skydd: varje befintlig rad måste finnas kvar i samma ordning. Enda undantaget är
 * registrets räknarrad "Nästa lediga nummer: N", som får bytas mot det nya numret.
 */
export function behallerAllt(gammal: string, ny: string): boolean {
	const arRaknare = (r: string) => /^Nästa lediga nummer:/.test(r);
	const nyaRader = ny.split("\n");
	let j = 0;
	for (const rad of gammal.split("\n")) {
		if (arRaknare(rad)) continue;
		while (j < nyaRader.length && nyaRader[j] !== rad) j++;
		if (j >= nyaRader.length) return false;
		j++;
	}
	return true;
}

function medRadbrytning(s: string): string {
	return s.length === 0 || s.endsWith("\n") ? s : s + "\n";
}

// ---------- Register ----------

export type RegisterRad = { nr: number; fil: string; sparad: string };

export function tolkaRegister(text: string): RegisterRad[] {
	const rader: RegisterRad[] = [];
	for (const rad of text.split("\n")) {
		const m = rad.match(/^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/);
		if (m) rader.push({ nr: Number(m[1]), fil: m[2], sparad: m[3] });
	}
	return rader;
}

/** Nästa nummer = högsta nummer i registret + 1. */
export function nastaNummer(text: string): number {
	const nr = tolkaRegister(text).map((r) => r.nr);
	return (nr.length ? Math.max(...nr) : 0) + 1;
}

const REGISTER_START = `# REGISTER: numrering av källfiler (enda sanningen om numreringen)
Regel: läs detta före varje ny källfil. Nästa nummer = högsta nummer nedan + 1.
| Nr | Fil | Sparad |
|---|---|---|
Nästa lediga nummer: 1
`;

/** Lägger till en rad i registret före raden "Nästa lediga nummer" och räknar upp den. */
function registerMedNyRad(gammal: string, rad: RegisterRad): string {
	const radText = `| ${pad2(rad.nr)} | ${rad.fil} | ${rad.sparad} |`;
	const nasta = `Nästa lediga nummer: ${rad.nr + 1}`;
	const re = /^Nästa lediga nummer:.*$/m;
	if (re.test(gammal)) {
		// Registret är en levande fil; bara raden "Nästa lediga nummer" byts, tabellen växer.
		return gammal.replace(re, `${radText}\n${nasta}`);
	}
	return medRadbrytning(gammal) + `${radText}\n${nasta}\n`;
}

// ---------- Spara ----------

export type SparaResultat = { nr: number; fil: string; sparad: string };

export async function spara(
	bucket: R2Bucket,
	titel: string,
	text: string,
	kalla = "MCP-anslutning",
): Promise<SparaResultat> {
	const slug = slugga(titel);
	for (let forsok = 0; forsok < 10; forsok++) {
		const register = (await lasText(bucket, REGISTER)) ?? REGISTER_START;
		const nr = nastaNummer(register) + forsok; // forsok > 0 bara om numret redan var taget i R2
		const fil = `kalla-${pad2(nr)}-${slug}.md`;
		// Krocka aldrig med en befintlig källfil med samma nummer (oavsett slug).
		const prefix = `kalla-${pad2(nr)}-`;
		const finns = await bucket.list({ prefix, limit: 1 });
		if (finns.objects.length > 0) continue;

		// Reservera numret atomiskt (skyddar mot två samtidiga sparningar med olika titlar).
		if (!(await skapaOmSaknas(bucket, `${RESERV}${pad2(nr)}`, fil))) continue;

		const sparad = stockholmTid();
		const innehall = `# Källa ${pad2(nr)}: ${titel} (sparad ${sparad}, skrivskyddat original, via ${kalla})\n${text}\n`;
		const ok = await skapaOmSaknas(bucket, fil, innehall);
		if (!ok) continue;

		await laggTill(bucket, REGISTER, (g) => registerMedNyRad(g, { nr, fil, sparad }), REGISTER_START);
		await laggTill(
			bucket,
			BOK,
			(g) =>
				medRadbrytning(g) +
				`\n## ${nr}. ${titel} (${sparad}) — källa: ${fil}\n${text}\n`,
			"# AI-minne som tjänst: huvudfil (berättelsen i turordning)\n",
		);
		// Indexet är valfritt: uppdatera "Senast uppdaterad" + ny rad i ett separat, tolerant steg.
		await uppdateraIndex(bucket, fil, titel, sparad).catch(() => undefined);
		return { nr, fil, sparad };
	}
	throw new Error("Kunde inte hitta ett ledigt nummer. Kontrollera register.md.");
}

/**
 * Indexet är ett bekvämlighetslager. Här får "Senast uppdaterad" bytas och en rad läggas till.
 * Misslyckas detta påverkar det inte källfilen, registret eller boken.
 */
async function uppdateraIndex(bucket: R2Bucket, fil: string, titel: string, sparad: string) {
	for (let forsok = 0; forsok < 5; forsok++) {
		const obj = await bucket.get(INDEX);
		const gammal = obj ? await obj.text() : "# INDEX (valfri genväg, kan vara inaktuell; källfilerna är sanningen)\n";
		if (gammal.includes(`- ${fil} `)) return;
		let ny = gammal.replace(/^Senast uppdaterad:[^.\n]*/m, `Senast uppdaterad: ${sparad}`);
		const rad = `- ${fil} — ${titel} (${sparad})`;
		const sistaRad = /^Hittar du inte något här:.*$/m;
		ny = sistaRad.test(ny) ? ny.replace(sistaRad, (m) => `${rad}\n${m}`) : medRadbrytning(ny) + rad + "\n";
		const res = obj
			? await bucket.put(INDEX, ny, { onlyIf: { etagMatches: obj.etag } })
			: await bucket.put(INDEX, ny, { onlyIf: new Headers({ "If-None-Match": "*" }) });
		if (res !== null) return;
	}
}

// ---------- Läs ----------

export async function listaFiler(bucket: R2Bucket): Promise<string[]> {
	const namn: string[] = [];
	let cursor: string | undefined;
	do {
		const res = await bucket.list({ cursor, limit: 1000 });
		for (const o of res.objects) if (!o.key.startsWith(RESERV)) namn.push(o.key);
		cursor = res.truncated ? res.cursor : undefined;
	} while (cursor);
	return namn.sort();
}

/** Tolkar "bok", "huvudfil", "index", "register", "13", "kalla-13" eller ett filnamn. */
export async function hittaFil(bucket: R2Bucket, fil: string): Promise<string | null> {
	const f = normalisera(fil.trim());
	if (["bok", "boken", "huvudfil", "huvudfilen", "huvudfil.md"].includes(f)) return BOK;
	if (["index", "indexet", "index.md"].includes(f)) return INDEX;
	if (["register", "registret", "register.md"].includes(f)) return REGISTER;
	const nr = f.match(/^(?:kalla-?|kalla\s+|källa\s+)?(\d{1,4})$/)?.[1];
	if (nr) {
		const res = await bucket.list({ prefix: `kalla-${pad2(Number(nr))}-`, limit: 1 });
		return res.objects[0]?.key ?? null;
	}
	if (await bucket.head(fil.trim())) return fil.trim();
	if (await bucket.head(`${fil.trim()}.md`)) return `${fil.trim()}.md`;
	return null;
}

/** Plockar ut avsnitt "## N." ur boken (eller ett avsnitt vars rubrik innehåller texten). */
export function plockaAvsnitt(text: string, avsnitt: string): string | null {
	const delar = text.split(/^(?=## )/m);
	const a = normalisera(avsnitt.trim());
	const nr = a.match(/^(\d+)\.?$/)?.[1];
	const traff = delar.find((d) => {
		const rubrik = normalisera(d.split("\n")[0] ?? "");
		if (!rubrik.startsWith("## ")) return false;
		return nr ? rubrik.startsWith(`## ${nr}.`) : rubrik.includes(a);
	});
	return traff ? traff.trimEnd() : null;
}

// ---------- Sök ----------

export type Traff = { fil: string; sparad: string; poang: number; utdrag: string[] };

/**
 * Nyckelords-/fritextsökning direkt i rådatan (version 1).
 * Semantisk sökning (Workers AI-embeddings + Vectorize) är steg 2.
 */
export async function sok(
	bucket: R2Bucket,
	fraga: string,
	opts: { medBokOchIndex?: boolean; max?: number } = {},
): Promise<Traff[]> {
	const max = opts.max ?? 8;
	const ord = Array.from(
		new Set(
			normalisera(fraga)
				.split(/[^a-z0-9]+/)
				.filter((w) => w.length >= 2),
		),
	);
	if (ord.length === 0) return [];
	const fras = normalisera(fraga.trim());

	const registerText = (await lasText(bucket, REGISTER)) ?? "";
	const sparadPerFil = new Map(tolkaRegister(registerText).map((r) => [r.fil, r.sparad]));

	const filer = (await listaFiler(bucket)).filter(
		(k) => KALLA_RE.test(k) || (opts.medBokOchIndex && (k === BOK || k === INDEX)),
	);

	const traffar: Traff[] = [];
	for (const fil of filer) {
		const obj = await bucket.get(fil);
		if (!obj) continue;
		const text = await obj.text();
		const norm = normalisera(text);
		// Normaliseringen tar bort kombinerande tecken; bygg en karta från normaliserad position
		// till originalposition så att utdragen visas med å, ä, ö.
		const karta = positionsKarta(text);

		let poang = 0;
		const positioner: number[] = [];
		if (fras.length > 3) {
			let i = norm.indexOf(fras);
			while (i !== -1) {
				poang += 5;
				positioner.push(i);
				i = norm.indexOf(fras, i + 1);
			}
		}
		let traffadeOrd = 0;
		for (const w of ord) {
			let i = norm.indexOf(w);
			if (i !== -1) traffadeOrd++;
			while (i !== -1) {
				poang += 1;
				positioner.push(i);
				i = norm.indexOf(w, i + 1);
			}
		}
		if (poang === 0) continue;
		poang += traffadeOrd * 3; // belöna filer som innehåller flera av orden

		const utdrag: string[] = [];
		let senast = -Infinity;
		for (const p of positioner.sort((a, b) => a - b)) {
			if (p - senast < 300) continue;
			senast = p;
			const start = karta[Math.max(0, p - 150)] ?? 0;
			const slut = karta[Math.min(norm.length, p + 250)] ?? text.length;
			utdrag.push((start > 0 ? "…" : "") + text.slice(start, slut).replace(/\s+/g, " ").trim() + (slut < text.length ? "…" : ""));
			if (utdrag.length >= 3) break;
		}
		const sparad =
			sparadPerFil.get(fil) ??
			text.match(/sparad\s+([0-9]{4}-[0-9]{2}-[0-9]{2}[^,)]*)/i)?.[1] ??
			obj.uploaded.toISOString();
		traffar.push({ fil, sparad, poang, utdrag });
	}
	return traffar.sort((a, b) => b.poang - a.poang).slice(0, max);
}

/** Karta: index i normaliserad text -> index i originaltext. */
function positionsKarta(text: string): number[] {
	const karta: number[] = [];
	for (let i = 0; i < text.length; i++) {
		const n = normalisera(text[i]!);
		for (let j = 0; j < n.length; j++) karta.push(i);
	}
	karta.push(text.length);
	return karta;
}
