param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$skillsRoot = Join-Path $repoRoot '.agents\skills'
New-Item -ItemType Directory -Path $skillsRoot -Force | Out-Null

# BMAD and Trellis use their native Codex installers. These are the remaining
# provider-neutral project skills, shared with the local Claude Code install.
$sharedSkills = @(
    'anysearch-skill',
    'brandkit',
    'brutalist-skill',
    'closure-code-review',
    'code-humanizer',
    'gpt-tasteskill',
    'image-to-code-skill',
    'imagegen-frontend-mobile',
    'imagegen-frontend-web',
    'minimalist-skill',
    'mineru',
    'onetake',
    'output-skill',
    'playwright-cli',
    'redesign-skill',
    'soft-skill',
    'stitch-skill',
    'taste-skill',
    'taste-skill-v1',
    'wds-0-alignment-signoff',
    'wds-0-project-setup',
    'wds-1-project-brief',
    'wds-2-trigger-mapping',
    'wds-3-scenarios',
    'wds-4-ux-design',
    'wds-5-agentic-development',
    'wds-6-asset-generation',
    'wds-7-design-system',
    'wds-8-product-evolution',
    'wds-agent-freya-ux',
    'wds-agent-saga-analyst'
)

$linked = 0
$already = 0
foreach ($skillPath in $sharedSkills) {
    $name = Split-Path -Path $skillPath -Leaf
    $source = Join-Path $repoRoot ".claude\skills\$skillPath"
    $sourceSkill = Join-Path $source 'SKILL.md'
    if (-not (Test-Path -LiteralPath $sourceSkill -PathType Leaf)) {
        Write-Warning "Skipping $name`: Claude skill is absent"
        continue
    }

    $destination = Join-Path $skillsRoot $name
    $relativeTarget = "..\..\.claude\skills\$skillPath"
    $existing = Get-Item -LiteralPath $destination -Force -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        # Windows PowerShell 5 exposes Target; PowerShell 7 also exposes LinkTarget.
        $existingTarget = @($existing.Target)[0]
        if ($existing.LinkType -in @('SymbolicLink', 'Junction') -and
            ($existingTarget -eq $relativeTarget -or $existingTarget -eq $source)) {
            $already++
            continue
        }
        throw "Refusing to replace existing Codex skill: $destination"
    }

    # Windows PowerShell 5 requires elevation for new symlinks; junctions do not.
    $linkType = if ($PSVersionTable.PSVersion.Major -lt 6) { 'Junction' } else { 'SymbolicLink' }
    New-Item -ItemType $linkType -Path $destination -Target $source | Out-Null
    $linked++
}

Write-Output "Shared Codex skills: $linked linked, $already already linked."
