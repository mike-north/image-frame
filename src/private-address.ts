const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/** Whether what is sent to this address stays on the same computer, or is encrypted. */
export const isPrivateAddress = ({ protocol, hostname }: URL): boolean =>
  protocol === "https:" || LOOPBACK.test(hostname);
