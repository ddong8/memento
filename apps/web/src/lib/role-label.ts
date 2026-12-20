export function roleLabel(role: string | undefined): string {
  return (
    ({
      owner: "所有者",
      admin: "管理员",
      member: "成员",
      user: "成员",
      viewer: "只读",
    } as Record<string, string>)[role || ""] ||
    role ||
    ""
  );
}
