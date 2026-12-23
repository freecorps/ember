import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";

export const ac = createAccessControl({ ...defaultStatements, project: ["create", "delete"] } as const);
export const roles = {
  owner: ac.newRole({ ...ownerAc.statements, project: ["create", "delete"] }),
  admin: ac.newRole({ ...adminAc.statements, project: ["create"] }),
  member: ac.newRole({ ...memberAc.statements }),
};
