import { createHash } from "crypto";

/**
 * Format numbers cleanly (e.g. 1250 -> 1.3k, 950 -> 950).
 */
export function formatNumber(num: number): string {
  if (num >= 1000000) {
    return (num / 1000000).toFixed(1).replace(/\.0$/, "") + "m";
  }
  if (num >= 1000) {
    return (num / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  }
  return num.toString();
}

/**
 * Escape XML special characters to prevent rendering or structure breaks in SVGs.
 */
export function escapeXml(str: string): string {
  return str.replace(/[<>&'"]/g, (char) => {
    switch (char) {
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "&": return "&amp;";
      case "'": return "&apos;";
      case "\"": return "&quot;";
      default: return char;
    }
  });
}

/**
 * Get SHA-256 hash of a string.
 */
export function getHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
