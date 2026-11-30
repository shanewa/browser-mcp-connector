' Cursor hook：无控制台窗口，在 WSL 里运行 node（使用 WSL 的 git）
Option Explicit

Dim fso, shell, root, scriptRel, cmd, i, waitForExit

If WScript.Arguments.Count < 1 Then
  WScript.Quit 1
End If

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName)))
scriptRel = WScript.Arguments(0)
cmd = "wsl.exe -e node """ & scriptRel & """"
waitForExit = False
For i = 1 To WScript.Arguments.Count - 1
  If WScript.Arguments(i) = "--force" Then
    waitForExit = True
  End If
  cmd = cmd & " """ & WScript.Arguments(i) & """"
Next

shell.CurrentDirectory = root
shell.Run cmd, 0, waitForExit
WScript.Quit 0
