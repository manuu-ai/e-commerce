import { PrismaClient } from "@prisma/client";
/** Prisma client connected as one service role (e.g. catalog_svc). The role's grants, not the client, enforce the schema boundary. */
export const prismaFor = (roleUrl: string) => new PrismaClient({ datasourceUrl: roleUrl, log: ["error"] });
