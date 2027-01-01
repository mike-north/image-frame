// A list of what is allowed, so that anything unexpected stops too.
const BELOW_1 = /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export const isBelow1 = (version) => typeof version === "string" && BELOW_1.test(version);
