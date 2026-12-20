import { createAuthClient } from "@neon/neon-js/auth";

export const authClient = createAuthClient(
  import.meta.env.VITE_NEON_AUTH_URL ||
    "https://ep-patient-violet-bh2250ac.neonauth.c-10.eu-central-1.aws.neon.tech/powertogether/auth",
);
