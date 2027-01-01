import type { Sql } from "../host.ts";
import type { Backend } from "./backend.ts";
import { type FakeState, FakeSwitchBot } from "./switchbot/fake.ts";
import { switchbot } from "./switchbot/index.ts";

/**
 * Made-up frames, to try the relay with. They are a maker of their own, so that neither they nor what was
 * entered for them is mixed up with real ones when `DEMO_FRAMES` is turned on or off.
 */
export function demo(): Backend {
  return {
    ...switchbot(),
    id: "demo",
    title: "SwitchBot (made up)",
    help: [
      "These two frames are made up, to try the relay. Nothing is sent to a real frame, and links to pictures aren't opened.",
      "The token is: fake-token",
      "The secret key is: fake-secret",
    ],
  };
}

/** The way to the made-up frames. What they show is stored, because the relay may stop at any moment. */
export function demoFetch(sql: Sql): typeof fetch {
  const fake = new FakeSwitchBot(
    ["Hall", "Stairs"].map((name, index) => ({
      deviceId: `demo-${index}`,
      name,
      imageUrl: `https://images.invalid/before-${index}.jpg`,
    })),
  );
  sql.exec("CREATE TABLE IF NOT EXISTS demo (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT)");
  const stored = sql.exec<{ state: string }>("SELECT state FROM demo").toArray()[0];
  if (stored) fake.restore(JSON.parse(stored.state) as FakeState);
  return async (input, init) => {
    const response = await fake.fetch(input, init);
    sql.exec("INSERT OR REPLACE INTO demo (id, state) VALUES (1, ?)", JSON.stringify(fake.state()));
    return response;
  };
}
