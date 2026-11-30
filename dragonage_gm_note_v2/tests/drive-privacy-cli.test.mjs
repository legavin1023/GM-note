import test from "node:test";
import assert from "node:assert/strict";
import {
  assertPermissionDrift,
  broad,
  stable,
} from "../scripts/google-maintenance/drive-privacy.mjs";
const owner = {
    id: "owner1234567",
    type: "user",
    emailAddress: "owner@example.test",
    role: "owner",
  },
  named = {
    id: "friend123456",
    type: "group",
    emailAddress: "group@example.test",
    role: "reader",
  },
  publicLink = {
    id: "anyoneWithLink",
    type: "anyone",
    role: "reader",
    allowFileDiscovery: false,
  };
test("ACL removal accepts missing public grant and preserves named users/groups", () => {
  assert.doesNotThrow(() =>
    assertPermissionDrift([publicLink, owner, named], [owner, named])
  );
  assert(broad(publicLink));
  assert(!broad(named));
});
test("new public/domain grants and named collaborator drift stop cutover", () => {
  assert.throws(
    () =>
      assertPermissionDrift(
        [owner, named],
        [owner, { ...named, role: "writer" }]
      ),
    /COLLABORATOR_DRIFT/
  );
  assert.throws(
    () =>
      assertPermissionDrift(
        [owner],
        [
          owner,
          {
            id: "domain123456",
            type: "domain",
            role: "reader",
            domain: "example.test",
          },
        ]
      ),
    /NEW_BROAD_PERMISSION/
  );
  assert.throws(
    () =>
      assertPermissionDrift(
        [owner, publicLink],
        [owner, { ...publicLink, role: "writer" }]
      ),
    /NEW_BROAD_PERMISSION/
  );
});
test("encrypted backup comparison is independent of object key insertion order", () =>
  assert.equal(
    stable({ b: 2, a: { d: 4, c: 3 } }),
    stable({ a: { c: 3, d: 4 }, b: 2 })
  ));
