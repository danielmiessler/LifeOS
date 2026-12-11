# Talk files

A talk file the speaker hands over is Markdown, and its Markdown structure is the structure of the talk. `Tools/Keynote.ts` parses it this way, and every intent that reads a talk file follows the same rules:

| In the file | In the talk |
|-------------|-------------|
| A heading (`#` to `######`) | Starts a new talking point. Its text is that point's first slide title, used exactly as written. A level-1 heading also names the talk when no `--title` is given. A heading with nothing spoken under it (a part heading) gives no slides; it frames the points nested beneath it. |
| A line of one to three dashes | Also starts a new talking point, with no title of its own. |
| A line starting with `>` | A direction for what to show: graphics, animation, art, video, a GIF, footage of a real thing. Never spoken, never in the notes. It goes to that talking point's designer. |
| A line wholly in parentheses | A stage note. Never spoken; treated as a direction. |
| Any other line | Presenter notes, read aloud word for word, one sentence per line. |

When the speaker provides a title, it is used. Everything they did not provide (a talking point's subtitle, the titles and subtitles of its later slides, every title in an untitled point) is written by the designer, consistent with the headings around it. To change a provided title for good, edit the heading in the talk file; `--set` edits last only until that point is redesigned.

The talk file (READ.md for Keynote, SCRIPT.md for an HTML lecture) is the source used to regenerate the deck. Make lasting changes in the talk file or in a section's design with `Keynote.ts --section N --direction`.
