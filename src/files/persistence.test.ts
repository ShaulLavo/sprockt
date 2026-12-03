import { expect, test } from "bun:test";
import { createPersistence, type SaveState } from "./persistence";

function tracked() {
  const states: SaveState[] = [];
  const persistence = createPersistence((state) => states.push(state));
  return { persistence, states };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a change is `saving` until the durable watermark reaches its mutation", () => {
  const { persistence } = tracked();
  expect(persistence.state).toBe("saved");
  persistence.observe(5n);
  expect(persistence.state).toBe("saving");
  persistence.durable(4n);
  expect(persistence.state).toBe("saving");
  persistence.durable(5n);
  expect(persistence.state).toBe("saved");
});

test("the watermark never moves back: an older commit reported late changes nothing", () => {
  const { persistence } = tracked();
  persistence.observe(9n);
  persistence.durable(9n);
  persistence.durable(3n);
  expect(persistence.state).toBe("saved");
  persistence.observe(10n);
  persistence.durable(7n);
  expect(persistence.state).toBe("saving");
});

test("a write is `saving` while it runs, and its own mutation holds `saved` back after it ends", () => {
  const { persistence } = tracked();
  persistence.durable(2n);
  const end = persistence.begin();
  expect(persistence.state).toBe("saving");
  end(3n);
  expect(persistence.state).toBe("saving");
  persistence.durable(3n);
  expect(persistence.state).toBe("saved");
  end(99n);
  expect(persistence.state).toBe("saved");
});

test("after a gap only a commit made after it can say `saved`, and a newer gap wins", () => {
  const { persistence } = tracked();
  persistence.observe(4n);
  persistence.durable(4n);
  const first = persistence.unknown();
  persistence.durable(50n);
  expect(persistence.state).toBe("saving");
  const second = persistence.unknown();
  first(60n);
  expect(persistence.state).toBe("saving");
  second(61n);
  expect(persistence.state).toBe("saved");
});

test("settled waits for the writes running at the call and their mutations, not later ones", async () => {
  const { persistence } = tracked();
  const end = persistence.begin();
  let done = false;
  const settled = persistence.settled().then(() => (done = true));
  end(7n);
  persistence.observe(20n);
  persistence.durable(6n);
  await tick();
  expect(done).toBe(false);
  persistence.durable(7n);
  await settled;
  expect(done).toBe(true);
  expect(persistence.state).toBe("saving");
});

test("a failure is `failed` until cleared, and storage taken away stays failed", async () => {
  const { persistence } = tracked();
  persistence.fail(new Error("lost"));
  expect(persistence.state).toBe("failed");
  await expect(persistence.settled()).rejects.toThrow("lost");
  persistence.clearFailure();
  expect(persistence.state).toBe("saved");
  persistence.stop(new Error("another tab"));
  persistence.clearFailure();
  expect(persistence.state).toBe("failed");
});
