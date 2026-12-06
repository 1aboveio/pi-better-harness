import type { collectDoctorReport, formatDoctorReport } from "../../packages/pi-better-server/src/runtime/doctor.ts";

export function verifyDoctorPolicyEvidence(
  engine: { collectDoctorReport: typeof collectDoctorReport; formatDoctorReport: typeof formatDoctorReport },
  options: Parameters<typeof collectDoctorReport>[0],
): Promise<void>;
