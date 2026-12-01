# Run the current plan of a HEC-RAS 6.6 project through its COM controller (RAS66.HECRASController)
# and write chosen output variables of chosen nodes, for every profile, as JSON.
#
# usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/hecras-run.ps1 `
#          -Project <file.prj> -Out <file.json> -River Cauce -Reach Tramo -Nodes "1000,999,200" `
#          -Vars "2,3,77,78,79" [-UpDn 0] [-TimeoutSec 180]
#
# The controller runs in a background job with a timeout, so a stuck HEC-RAS window cannot hang the
# caller; any Ras.exe started during the run is killed at the end. Arrays passed ByRef to the VB6
# controller are 1-based SAFEARRAYs: PowerShell cannot marshal them, so a small C# shim with
# `dynamic` does the COM calls.
param(
  [Parameter(Mandatory)] [string] $Project,
  [Parameter(Mandatory)] [string] $Out,
  [string] $River = "Cauce", [string] $Reach = "Tramo",
  [Parameter(Mandatory)] [string] $Nodes,
  [Parameter(Mandatory)] [string] $Vars,
  [string] $UpDn = "0,1,2",
  [int] $TimeoutSec = 180
)
$ErrorActionPreference = "Stop"
$before = @(Get-Process Ras -ErrorAction SilentlyContinue | ForEach-Object Id)
$Project = (Resolve-Path $Project).Path

$job = Start-Job -ArgumentList $Project, $River, $Reach, $Nodes, $Vars, $UpDn -ScriptBlock {
  param($prj, $river, $reach, $nodes, $vars, $updn)
  $src = @"
using System;
using System.Text;
using System.Globalization;
public static class RasRun {
  static string J(string s) { return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }
  // the controller fills VB6 1-based arrays
  static Array Arr(int n) { return Array.CreateInstance(typeof(string), new int[] { n }, new int[] { 1 }); }
  static string N(double v) { return double.IsNaN(v) || double.IsInfinity(v) ? "null" : v.ToString("R", CultureInfo.InvariantCulture); }
  public static string Run(string prj, string river, string reach, string nodes, string vars, string updn) {
    dynamic r = Activator.CreateInstance(Type.GetTypeFromProgID("RAS66.HECRASController"));
    var sb = new StringBuilder(); string step = "start";
    try {
      r.Compute_HideComputationWindow();
      step = "open"; r.Project_Open(prj);
      int nmsg = 0; Array msgs = Arr(1000);
      step = "compute"; bool ok = r.Compute_CurrentPlan(ref nmsg, ref msgs, true);
      step = "messages";
      sb.Append("{\"computed\":" + (ok ? "true" : "false") + ",\"messages\":[");
      if (msgs != null) { bool first = true; for (int i = msgs.GetLowerBound(0); i <= msgs.GetUpperBound(0); i++) { var m = msgs.GetValue(i) as string; if (string.IsNullOrEmpty(m)) continue; sb.Append((first ? "" : ",") + J(m)); first = false; } }
      sb.Append("],\"profiles\":[");
      int np = 0; Array pn = Arr(1000);
      step = "profiles"; r.Output_GetProfiles(ref np, ref pn);
      for (int p = 1; p <= np; p++) sb.Append((p > 1 ? "," : "") + J((string)pn.GetValue(pn.GetLowerBound(0) + p - 1)));
      sb.Append("],\"nodes\":{");
      step = "nodes"; int iv = r.Output_GetRiver(river);
      int ir = r.Output_GetReach(iv, reach);
      var ns = nodes.Split(','); var vs = vars.Split(','); var us = updn.Split(',');
      for (int k = 0; k < ns.Length; k++) {
        int node = r.Output_GetNode(iv, ir, ns[k].Trim());
        sb.Append((k > 0 ? "," : "") + J(ns[k].Trim()) + ":{\"index\":" + node);
        foreach (var u in us) {
          sb.Append("," + J("updn" + u.Trim()) + ":{");
          for (int j = 0; j < vs.Length; j++) {
            int v = int.Parse(vs[j]);
            sb.Append((j > 0 ? "," : "") + J(vs[j].Trim()) + ":[");
            for (int p = 1; p <= np; p++) { double x = (double)(float)r.Output_NodeOutput(iv, ir, node, int.Parse(u), p, v); sb.Append((p > 1 ? "," : "") + N(x)); }
            sb.Append("]");
          }
          sb.Append("}");
        }
        sb.Append("}");
      }
      sb.Append("}}");
      r.Project_Close();
    } catch (Exception e) { throw new Exception("HEC-RAS controller failed at " + step + ": " + e.Message); }
    finally { try { r.QuitRas(); } catch { } }
    return sb.ToString();
  }
}
"@
  Add-Type -TypeDefinition $src -ReferencedAssemblies Microsoft.CSharp
  [RasRun]::Run($prj, $river, $reach, $nodes, $vars, $updn)
}

try {
  if (Wait-Job $job -Timeout $TimeoutSec) {
    $res = Receive-Job $job -ErrorAction Stop
    if (-not $res) { throw "HEC-RAS returned nothing" }
    [System.IO.File]::WriteAllText($Out, ($res -join ""), (New-Object System.Text.UTF8Encoding $false))
  } else { Stop-Job $job; throw "HEC-RAS did not finish within $TimeoutSec s" }
} finally {
  Remove-Job $job -Force -ErrorAction SilentlyContinue
  Get-Process Ras -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id } | Stop-Process -Force -ErrorAction SilentlyContinue
}
