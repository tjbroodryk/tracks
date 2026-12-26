Output "/out/guide.mp4"
Output "/out/guide.gif"

Set Shell bash
Set FontFamily "JetBrains Mono"
Set FontSize 20
Set Width 1200
Set Height 800
Set Padding 30
Set Theme "Catppuccin Mocha"
Set TypingSpeed 60ms
Set WaitTimeout 20s

Type "tracks"
Sleep 500ms
Enter

Wait+Screen /Anything to leave out/
Sleep 3s
Enter

Wait+Screen /same one as DATABASE_URL/
Sleep 3s
Down@500ms 3
Sleep 700ms
Enter
Wait+Screen /Where it was found/
Sleep 3s
Down@700ms 1
Sleep 1s
Enter

Wait+Screen /What next/
Sleep 1500ms
Down@500ms 2
Sleep 800ms
Enter
Wait+Screen /Next: tracks dev/
Sleep 2s

Hide
Type `clear && sed -i 's/"version": 1,/"version": 1,\n  "target": "railway",/' infra.json && clear`
Enter
Sleep 500ms
Show

Type "tracks plan"
Sleep 500ms
Enter
Wait+Screen /Nothing was created/
Sleep 5s
