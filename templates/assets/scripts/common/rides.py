"""Starter flying-mount roster and guarded lookup for DEMO-GAME-050."""

STARTER_RIDES = (
	{"rideId": 1, "name": "青云剑", "kind": 0, "speed": 8},
	{"rideId": 2, "name": "机关飞舟", "kind": 1, "speed": 6},
)


def starter_rides():
	"""Return independent rows so entity state never mutates the catalog."""
	return [dict(ride) for ride in STARTER_RIDES]


def find_ride(roster, ride_id):
	"""Find a strictly typed ride ID; bool is not accepted as integer 1."""
	if isinstance(ride_id, bool) or not isinstance(ride_id, int) or ride_id <= 0:
		return None
	for ride in roster or ():
		if not isinstance(ride, dict):
			continue
		candidate = ride.get("rideId")
		if isinstance(candidate, bool) or not isinstance(candidate, int):
			continue
		if candidate == ride_id:
			name = ride.get("name")
			kind = ride.get("kind")
			speed = ride.get("speed")
			if (not isinstance(name, str) or not name
					or isinstance(kind, bool) or not isinstance(kind, int) or kind not in (0, 1)
					or isinstance(speed, bool) or not isinstance(speed, int) or not 1 <= speed <= 65535):
				return None
			return ride
	return None


def mount_state(roster, ride_id):
	"""Return the authoritative (ride ID, cell speed), or None if unavailable."""
	ride = find_ride(roster, ride_id)
	if ride is None:
		return None
	return ride["rideId"], ride["speed"]
