import { ApiError, apiFetch } from "@/lib/api";

const fileTimestamp = (date: Date) => {
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  return `${day}-${pad(date.getHours())}${pad(date.getMinutes())}`;
};

export const downloadBackup = async (): Promise<string> => {
  const response = await apiFetch("/api/backup", { method: "POST" });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { message?: string } | null;
    throw new ApiError(response.status, data?.message ?? "Yedek alınamadı");
  }

  const fileName = `cakir-oto-yedek-${fileTimestamp(new Date())}.zip`;
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return fileName;
};
