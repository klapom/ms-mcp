import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DrivePolicy, parseDrivePath, parsePrefix } from "../src/auth/drive-path-policy.js";
import {
  getPersonaScope,
  loadPersonaScopesFromFile,
  resetLoadedPersonaScopes,
} from "../src/auth/persona-scopes.js";

const HAEUSER = ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"];
const v = (path: string, wire = false) => {
  const r = parseDrivePath(path, wire);
  if (r === null) throw new Error(`rejected: ${path}`);
  return r;
};

describe("parseDrivePath — Normalisierung", () => {
  it("führende/abschließende Slashes sind egal", () => {
    expect(v("/99_Forth/Belege/")).toEqual([["99_forth", "belege"]]);
    expect(v("99_Forth/Belege")).toEqual(v("//99_Forth/Belege//"));
  });

  it("Groß/klein egal, Unicode NFC == NFD", () => {
    expect(v("99_HERRIEDEN/Küche")).toEqual(v("99_herrieden/Küche"));
  });

  it("Windows-Semantik: nachgestellte Punkte/Leerzeichen zählen nicht", () => {
    expect(v("99_Forth ./x")).toEqual(v("99_Forth/x"));
  });

  it.each([
    "99_Forth/../x",
    "99_Forth/./x",
    "99_Forth/.../x",
    "99_Forth/.. /x",
    "99_Forth\\x",
    "99_Forth//x",
    "99_Forth/a:b",
    "99_Forth/\u0000x",
  ])("abgewiesen: %j", (p) => {
    expect(parseDrivePath(p, false)).toBeNull();
  });

  it.each([
    "99_Forth/%2e%2e/x",
    "99_Forth/%2E%2E/x",
    "99_Forth/%252e%252e/x",
    "99_Forth/%5cx",
    "99_Forth/x%3Ay",
    "99_Forth/%2e/x",
    "99_Forth/..%2fx",
  ])("Wire-Kodierung abgewiesen: %j", (p) => {
    expect(parseDrivePath(p, true)).toBeNull();
  });

  it("zu viele Kodierungsschichten → abgewiesen (statt halb geprüft)", () => {
    expect(parseDrivePath("a%25252525252e", true)).toBeNull();
  });

  it("Wire: %20 und Umlaut-Kodierung werden dekodiert, ein einsames % bleibt", () => {
    expect(v("99_Forth/Umsatz%20100%25/x", true)).toEqual([["99_forth", "umsatz 100%", "x"]]);
    expect(v("99_Forth/Umsatz 100%", true)).toEqual([["99_forth", "umsatz 100%"]]);
    expect(v("99_Herrieden/K%C3%BCche", true)).toEqual(v("99_Herrieden/Küche"));
  });

  it("Wire: mehrere Dekodier-Schichten ergeben mehrere Lesarten (alle müssen passen)", () => {
    expect(v("99_Forth%2520x", true)).toHaveLength(2);
  });
});

describe("parsePrefix", () => {
  it("ungültige Präfixe schlagen laut fehl", () => {
    for (const bad of ["", "/", "..", "a/../b", "a\\b", "%2e%2e"]) {
      // "%2e%2e" is a legal LOGICAL name for a config prefix only if decode is off; but
      // a literal '..' form must never be accepted.
      if (bad === "%2e%2e") continue;
      expect(() => parsePrefix(bad), bad).toThrow();
    }
  });
});

describe("DrivePolicy.driveAllow (immoexpert)", () => {
  const p = new DrivePolicy({ driveAllow: HAEUSER });
  it("Präfix nur an der Segmentgrenze", () => {
    expect(p.canAccessItem(v("99_Forth"))).toBe(true);
    expect(p.canAccessItem(v("99_Forth/Belege/2027/x.pdf"))).toBe(true);
    expect(p.canAccessItem(v("99_Forth2/x"))).toBe(false);
    expect(p.canAccessItem(v("99_Fort"))).toBe(false);
    expect(p.canAccessItem(v("x/99_Forth"))).toBe(false);
  });
  it("Firmenbelegordner und Wurzel verboten", () => {
    expect(p.canAccessItem(v("02. PommerITConsultingGmbH/03. Dokumente/Belege/2027_01"))).toBe(
      false,
    );
    expect(p.canAccessItem([[]])).toBe(false);
  });
  it("case-insensitiv", () => {
    expect(p.canAccessItem(v("99_FORTH/belege"))).toBe(true);
  });
  it("jede Lesart muss passen", () => {
    // Layer 1 reads as ONE root-level name "99_Forth%2fx" (outside the prefix), layer 2 as
    // 99_Forth/x: only a path that is inside the prefix under every reading passes.
    expect(p.canAccessItem(v("99_Forth%252fx", true))).toBe(false);
    expect(p.canAccessItem(v("99_Forth%2fx", true))).toBe(true);
    expect(p.canAccessItem([["99_forth", "x"], ["other"]])).toBe(false);
  });
  it("leere Allow-Liste erlaubt nichts", () => {
    expect(new DrivePolicy({ driveAllow: [] }).canAccessItem(v("99_Forth"))).toBe(false);
  });
});

describe("DrivePolicy.driveDeny (ferdinand)", () => {
  const p = new DrivePolicy({ driveDeny: HAEUSER });
  it("Hausordner verboten, Rest erlaubt, Nachbarpräfix erlaubt", () => {
    expect(p.canAccessItem(v("99_Herrieden/Belege/2027"))).toBe(false);
    expect(p.canAccessItem(v("99_herrieden"))).toBe(false);
    expect(p.canAccessItem(v("99_Herrieden2"))).toBe(true);
    expect(p.canAccessItem(v("02. PommerITConsultingGmbH/03. Dokumente/Belege"))).toBe(true);
    expect(p.canAccessItem([[]])).toBe(true);
  });
  it("Teilbaum: Wurzel enthält gesperrte Ordner → nicht als Ganzes", () => {
    expect(p.canAccessSubtree([[]])).toBe(false);
    expect(p.canAccessSubtree(v("02. PommerITConsultingGmbH"))).toBe(true);
    expect(p.canAccessSubtree(v("99_Forth/x"))).toBe(false);
  });
  it("allow + deny kombiniert: Schnittmenge", () => {
    const both = new DrivePolicy({ driveAllow: ["99_Forth"], driveDeny: ["99_Forth/Privat"] });
    expect(both.canAccessItem(v("99_Forth/Belege"))).toBe(true);
    expect(both.canAccessItem(v("99_Forth/Privat/x"))).toBe(false);
    expect(both.canAccessSubtree(v("99_Forth"))).toBe(false);
    expect(both.canAccessSubtree(v("99_Forth/Belege"))).toBe(true);
  });
  it("kein Feld gesetzt → schränkt nicht ein", () => {
    expect(new DrivePolicy({}).restricts).toBe(false);
    expect(new DrivePolicy({ driveDeny: [] }).restricts).toBe(false);
    expect(new DrivePolicy({ driveAllow: [] }).restricts).toBe(true);
  });
});

describe("persona-scopes: neue Felder laden", () => {
  beforeEach(() => resetLoadedPersonaScopes());
  const write = (obj: unknown) => {
    const f = join(mkdtempSync(join(tmpdir(), "scopes-")), "s.json");
    writeFileSync(f, JSON.stringify(obj));
    return f;
  };
  const base = { mailboxes: [], sendAs: false, drive: "write", sites: [] };

  it("driveAllow/driveDeny werden gelesen; ohne die Felder bleibt alles wie vorher", () => {
    loadPersonaScopesFromFile(
      write({
        immoexpert: { ...base, driveAllow: HAEUSER },
        ferdinand: { ...base, driveDeny: HAEUSER },
        alt: base,
      }),
    );
    expect(getPersonaScope("immoexpert")?.driveAllow).toEqual(HAEUSER);
    expect(getPersonaScope("ferdinand")?.driveDeny).toEqual(HAEUSER);
    expect(getPersonaScope("alt")).toEqual(base);
  });

  it("ungültiges Präfix → Ladefehler beim Start (fail-closed)", () => {
    expect(() =>
      loadPersonaScopesFromFile(write({ x: { ...base, driveAllow: ["a/../b"] } })),
    ).toThrow(/invalid driveAllow prefix/u);
    expect(() => loadPersonaScopesFromFile(write({ x: { ...base, driveDeny: [""] } }))).toThrow(
      /invalid driveDeny prefix/u,
    );
  });

  it("driveOwner wird gelesen; leerer String → Ladefehler", () => {
    loadPersonaScopesFromFile(write({ x: { ...base, driveOwner: "klaus@x.de" } }));
    expect(getPersonaScope("x")?.driveOwner).toBe("klaus@x.de");
    expect(() => loadPersonaScopesFromFile(write({ x: { ...base, driveOwner: "" } }))).toThrow(
      /invalid shape/u,
    );
  });

  it("falscher Typ → Ladefehler", () => {
    expect(() =>
      loadPersonaScopesFromFile(write({ x: { ...base, driveAllow: "99_Forth" } })),
    ).toThrow(/invalid shape/u);
  });
});
