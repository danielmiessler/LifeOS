<div align="center">

<img src="https://beehiiv-images-production.s3.amazonaws.com/uploads/asset/file/2012aa7c-a939-4262-9647-7ab614e02601/extwis-logo-miessler.png?t=1704502975" alt="extwislogo" width="400" height="400"/>

# `/extractwisdom`

<h4><code>extractwisdom</code> is a <a href="https://github.com/danielmiessler/fabric" target="_blank">Fabric</a> pattern that <em>extracts wisdom</em> from any text.</h4>

[Description](#description) •
[Functionality](#functionality) •
[Usage](#usage) •
[Output](#output) •
[Meta](#meta)

</div>

<br />

## Description

**`extractwisdom` addresses the problem of **too much content** and too little time.**

_Not only that, but it's also too easy to forget the stuff we read, watch, or listen to._

This pattern _extracts wisdom_ from any content that can be translated into text, for example:

- Podcast transcripts
- Academic papers
- Essays
- Blog posts
- Really, anything you can get into text!

## Functionality

When you use `extractwisdom`, it pulls the following content from the input.

- `IDEAS`
  - Extracts the best ideas from the content, i.e., what you might have taken notes on if you were doing so manually.
- `QUOTES`
  - Some of the best quotes from the content.
- `REFERENCES`
  - External writing, art, and other content referenced positively during the content that might be worth following up on.
- `HABITS`
  - Habits of the speakers that could be worth replicating.
- `RECOMMENDATIONS`
  - A list of things that the content recommends Habits of the speakers.

### Use cases

`extractwisdom` output can help you in multiple ways, including:

1. `Time Filtering`<br />
   Allows you to quickly see if content is worth an in-depth review or not.
2. `Note Taking`<br />
   Can be used as a substitute for taking time-consuming, manual notes on the content.

## Usage

You can reference the `extractwisdom` **system** and **user** content directly like so.

### Pull the _system_ prompt directly

```sh
curl -sS https://github.com/danielmiessler/fabric/blob/main/extract-wisdom/dmiessler/extract-wisdom-1.0.0/system.md
```

### Pull the _user_ prompt directly

```sh
curl -sS https://github.com/danielmiessler/fabric/blob/main/extract-wisdom/dmiessler/extract-wisdom-1.0.0/user.md
```

## Output

An invented example from a workshop interview.

```markdown
## SUMMARY:

A library lends tools to people who need them occasionally.

## IDEAS:

1. Lending gives residents access to equipment they seldom need.

## QUOTES:

1. "I needed a drill for ten minutes and a place to return it."

## HABITS:

1. Check the tool's condition before returning it.

## FACTS:

1. This example workshop lends hand tools for one week.

## REFERENCES:

1. The fictional library's tool-lending guide.
```

This allows you to quickly extract what's valuable and meaningful from the content for the use cases above.

## Meta

- **Author**: Daniel Miessler
- **Version Information**: Based on the upstream Fabric pattern.
- **Published**: January 5, 2024
