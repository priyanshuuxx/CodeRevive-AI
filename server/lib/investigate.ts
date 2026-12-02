type Finding = { id: string; rule: string; severity: string; file: string; line: number; description: string; evidence: string; suggestion: string; confidence: string };

export function investigateFinding(finding: Finding) {
  return {
    findingId: finding.id,
    title: finding.description,
    category: finding.rule,
    severity: finding.severity,
    affectedFiles: [{ file: finding.file, line: finding.line }],
    evidence: finding.evidence,
    rootCause: { status: "suspected", explanation: "Static analysis identified this source-level pattern. No runtime execution has been performed." },
    recommendedFix: finding.suggestion,
    confidence: finding.confidence,
    verification: { status: "blocked", reason: "Verification needs a hardened execution worker and applicable test command." },
  };
}
