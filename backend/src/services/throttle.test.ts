import assert from "node:assert/strict";
import { test } from "node:test";
import { Throttle, addressKey } from "./throttle.ts";

test("address keys: IPv4 as it is, IPv6 by its /64", () => {
	assert.equal(addressKey("203.0.113.7"), "203.0.113.7");
	assert.equal(addressKey("::ffff:203.0.113.7"), "203.0.113.7");
	assert.equal(addressKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
	assert.equal(addressKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
	assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
	assert.equal(addressKey("::1"), "0:0:0:0::/64");
	assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0:0::/64");
	assert.equal(addressKey("64:ff9b::203.0.113.7"), "64:ff9b:0:0::/64");
	assert.equal(addressKey("1:2:3:4:5:6:203.0.113.7"), "1:2:3:4::/64");
	assert.equal(addressKey("unknown"), "unknown");

	// Every address of a /64 shares one counter
	const throttle = new Throttle(2, 60e3, 60e3);
	for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::2"]) assert.equal(throttle.hit(addressKey(ip)), true);
	assert.equal(throttle.hit(addressKey("2001:db8:1:2:ffff::3")), false);
	assert.equal(throttle.hit(addressKey("2001:db8:1:3::1")), true);
});
