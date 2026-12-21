import { formatEventId, isoTimestamp, nextEventNumber } from "./eventId";

describe("formatEventId()", () => {
  const uuidv4 = () => formatEventId(nextEventNumber());

  it("should calculate a valid UUIDv4", () => {
    const uuid = uuidv4();

    // UUID v4 regex pattern
    const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    expect(uuid).toMatch(uuidV4Regex);
    expect(uuid).toHaveLength(36);
    expect(uuid[8]).toBe("-");
    expect(uuid[13]).toBe("-");
    expect(uuid[14]).toBe("4");
    expect(uuid[18]).toBe("-");
    expect(["8", "9", "a", "b"]).toContain(uuid[19]);
    expect(uuid[23]).toBe("-");
  });

  it("generates valid RFC 4122 UUIDs across multiple iterations", () => {
    const uuidV4Regex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const u = uuidv4();
      expect(u).toMatch(uuidV4Regex);
      seen.add(u);
    }
    expect(seen.size).toBe(200);
  });

  it("generates a different value for each of many calls", () => {
    const ids = Array.from({ length: 10_000 }, uuidv4);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("generates different values on subsequent calls", () => {
    expect(uuidv4()).not.toBe(uuidv4());
  });
});

describe("isoTimestamp()", () => {
  it("formats a time like Date.toISOString(), also after another second", () => {
    for (const milliseconds of [0, 7, 999, 1000, 1798761599999, 1798761600000, 1798761600042, 1000]) {
      expect(isoTimestamp(milliseconds)).toBe(new Date(milliseconds).toISOString());
    }
  });
});
