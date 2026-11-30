// src/auth.ts
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { db } from "./db/connect";
import { username, openAPI } from "better-auth/plugins";
import * as authSchema from "../auth-schema";

const SESSION_REFRESH_THRESHOLD_S = 60 * 5; // 5 minutes
const SESSION_EXPIRE_S = 60 * 60 * 24;

export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
  emailAndPassword: {
    enabled: true,
  },
  plugins: [username(), openAPI()],
  user: {
    additionalFields: {
      firstName: {
        type: "string",
        required: true,
      },
      lastName: {
        type: "string",
        required: true,
      },
    },
  },
  session: {
    expiresIn: SESSION_EXPIRE_S,
    updateAge: SESSION_REFRESH_THRESHOLD_S,
    // Session listing is informational, not a sensitive operation: without
    // freshAge 0, Better Auth's fresh-session middleware would reject the
    // device list once a still-valid session outlives freshAge (24h).
    freshAge: 0,
  },
  socialProviders: {
    // google: {
    //   clientId: process.env.GOOGLE_CLIENT_ID!,
    //   clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    // },
    // github: {
    //   clientId: process.env.GITHUB_CLIENT_ID!,
    //   clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    // },
  },
});
