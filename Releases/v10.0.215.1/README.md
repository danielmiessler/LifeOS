<img src="art/release-art.png" width="100%">

# LifeOS 10.0.215.1: Built for Your First Hour

This is the first public release since 8.761.0. The Algorithm now lives inside one Constitution, and a fix reads verified only with a recorded proof. Work runs on every machine you own, a hung turn can text you its cause, and one security design says what protects each door. Pulse is redrawn, your DA answers texts over iMessage, and the Loop gives each TELOS gap one move. Starting is easier too: one consent, three questions, Core skills by default. 694 public issues and pull requests closed since 8.761.0.

## What's new at a glance

- One Constitution holds the Algorithm and every system rule; your Preferences hold yours.
- A fix reads verified only when a recorded proof shows it failing before and passing after.
- Agents rewritten around outcomes; Council asks Anthropic, OpenAI and Google the same question.
- Fleet sends work to your other machines, and a skiff runs a job in a throwaway VM.
- Hung turns named, dead workflow runs closed, cut-off sessions restored with `/rs`.
- One security design for every door, plus Claude Code's Bash sandbox where the host supports it.
- Pulse redrawn: six page groups, phone width, 26 themes, honest empty states.
- Text your DA over iMessage with the same skills and memory as the terminal.
- The Loop turns each TELOS gap into one move, on the schedule you set.
- Linux and Windows fixes from your reports; plugins that load.
- An install built for your first hour: one consent, three questions, and an uninstall that previews, then removes what it added.

## The Algorithm and the Constitution

The rules that run LifeOS lived in four documents that repeated each other, and copies of the same rule had drifted apart. About 7,500 lines of hook code decided which model ran each request. A fix read verified when someone said so, and a check could pass for months without ever having been shown to fail.

- One Constitution. The system prompt is now `LIFEOS/CONSTITUTION.md`, with the Algorithm inside it as five sections. Doctrine is two documents: the Constitution and your Preferences (`USER/CONFIG/PREFERENCES.md`). The Constitution's § Context map replaces `CLAUDE.md`. `StartupContext.ts` names the files every session starts with, so the launcher, texting and headless jobs load the same thing. LifeOS loads through the `lifeos` command; a plain `claude` session starts without the Constitution.
- Routing is a preference. The hook code that chose a model for each request is deleted. Your Preferences' § Routing is five plain lines: the main model carries the session, the top model takes the hardest calls, a cheaper one builds, and deploys, secrets and irreplaceable data never go to the cheapest. Every switch to another model, the Fable judgment below included, shows one line saying which and why.
- A shorter Algorithm. A Bitter Lesson audit of its 45 rules cut 24 that another document already stated and moved 9 to the documents that own them. Algorithm 10.1.0.0 is five Constitution sections, 11.8 KB, with eleven completion criteria.
- Scrutiny follows consequence. How hard a move is to undo sets how much checking comes before it. An answer that would change doctrine gets the scrutiny that change deserves, however short it is.
- A fix needs its proof. From this release, `LIFEOS/REVIEW/Review.ts prove` is the only way a fix reads verified. A code fix is proven when a test of its miss fails on the commit before the fix and passes on the fix. A prompt fix is proven by replaying the recorded turn against an unfixed control. A miss that can't be replayed reads "proof owed". The daily review proves waiting regression plans with no model call; prompt replays run by hand.
- A check has to fail once first. Gate fidelity is now a verification rule (#2317, @abseg): a check is unverified until it has failed a known-bad specimen and passed a known-good one. The integrity check prints a skipped check as NOT MEASURED, where it used to print a green tick (#2600, @MatiasBarboza). @drpaulobernardy filed two runs of reports about failures that looked like success, and each of those paths now says what went wrong.
- ISAs keep up with the work. The check that keeps an ISA in step with its code asks git what changed. It used to count edits, which scripts never made. The main session is the only writer of an ISA and ticks a criterion only from evidence it has seen.
- Answers say where they stand. A final answer's first line says done, needs you, still running or failed, and the format check flags a first line the sections under it contradict.

## Agents, models and second opinions

Each agent file had grown into a long script written for older models, and a second opinion from another lab went through a wrapper agent that safeguards kept stopping.

- Agents rewritten around their outcome. All fifteen shipped agent files now say what each agent owes, keeping only safety gates, tool contracts and output formats, with a tools allowlist and a pinned model. Anthropic tiers are dispatched natively, under one builder contract every subagent receives.
- Council seats three labs. It puts one question to one strong model each from Anthropic, OpenAI and Google with the same brief: a blind first round, then cross-examination. The personas are gone.
- Google's workers run sandboxed. Neon, Carbon and Argon run the Gemini CLI through `Worker.ts` under a Seatbelt profile of our own. Under Google's stock profile a worker could read the whole disk. A second look from another lab is a direct `Worker.ts sol --mode audit` call.
- Fable for the hardest turns. While your Fable budget has room, a fast Assay judgment of each terminal prompt over three words moves the hardest turns to the top model, and `FableBudget.ts` reads your own subscription usage to decide.
- Local lanes run only when you name them. Qwen and Inkling 2 Mini run open-weight models on your own Ollama hosts.

## Every machine you own, and what is still running

Every agent, build and page check used to run on the Mac in front of you, and a hung turn or a dead workflow runner could sit there unnoticed, with no alert.

- Fleet puts work on your machines. `fleet enroll` proves a machine's SSH is key-only and reads its hardware. `Worker.ts --host` sends a worker there with only its task folder: no `.git`, no credential files. A skiff is a throwaway virtual machine on a fleet machine, struck on every exit path. Unattended page checks run on fleet browsers and leave the window on your screen alone.
- Hangs get named. `SessionTree.ts` tells a long turn from a silent one, and once you install Vigil and a text channel, a hung turn sends one text naming its cause. The Workflows dispatcher closes a run whose runner died and admits work by kind. Pulse's /watcher page gives one health verdict across six areas.
- Cut-off sessions come back. `/rs` finds the sessions an outage cut off mid-turn and reopens each one on the harness's own resume.

## One security design

A LifeOS install is reached from the terminal, text messages, scheduled jobs and other doors, and each door used to carry its own guard. The guards disagreed.

- Three parts, stated once. The acting model treats instructions inside content as data. In auto mode, Claude Code's judge rules on each action that can send data out or change how the system behaves; the terminal uses it only after you say yes. Limits on reach are set when a session starts. `LIFEOS/DOCUMENTATION/Security/SecurityModel.md` has a table of which door gets which part. `SecretCanary.ts` plants a fake secret at each door and checks that nothing comes back out whenever you run or schedule it.
- Claude Code's sandbox is enabled. New installs turn it on in settings. Where the host supports it (macOS, and Linux with bubblewrap and socat), shell writes are limited to the working folder, temp and the LifeOS data folders, and reads of credential files and `.env` are denied. Without it, permission rules alone apply.
- Fewer things run without asking. Shipped settings stop pre-approving `awk`, `sed`, `find`, `tee` and other commands that look read-only but can write or run code, and the installer adds the deny rules to a settings file that already has permissions (#2516, @drpaulobernardy).
- Three labs read every shipped file. Sol covered 4,121 files in 122 batches, Neon read the path from install to first reply, and Carbon read the installer, guards and doors for security. About 400 fixes landed with tests.
- Every passage is checked for someone's own history. A review reads every shipped file, and a passage can only be cleared as invented, a labelled sample, generic or public on purpose. The first full read found about 2,200 passages of maintainer history and real examples. They were rewritten or moved into each install's private config.
- The texting guard, a hook every tool call from a text session passes through, closes its gaps. A script can no longer smuggle a held action past it, a held action is shown to you whole before you approve it, and a foreign number no longer reads as a US one. The advisories are under Security credits.

## Pulse, redrawn

Pulse pages had grown into long tables and developer text, and a failed feed could put raw error output on the page.

- Find a page by what you need. Navigation is six groups with a plain line per page, and the ⌘K palette searches those lines.
- Every page redrawn. Figures are drawn marks, empty and failed states are designed, and pages work at phone width. A failed feed says which feed, since when and how to try again.
- Absent reads as absent. About fifty pages were audited against their live data and each wrong number fixed at its source. Opening a page never starts a model call.
- 26 themes in a gallery picker with live preview, over a live sky with Earth at its real phase.

## Texting and voice

- Tex texts your DA over iMessage on Linq's free Hobby plan, with the same identity, skills and memory as the terminal. A Worker on your own Cloudflare account holds texts until your Mac picks them up. Deleting, deploying, publishing and spending each ask one question in the thread, and a "yes" runs that action once.
- One voice. Local voices speak through `ElevenTTS.ts` on ElevenLabs, and the phone line's Worker renders the same main voice with the same pace rule and pronunciations.

## Memory, TELOS and the Loop

- The memory reviewer reads your words whole. @IvanLeontev-stack found it cut every message at 2,000 characters, and @maikschneider and @Bowlerjim sent fixes (#2389, #2312, PRs #2314 and #2408). Within its window of recent exchanges, long messages are read in pieces and long replies keep their opening and conclusion. Terminal prompts no longer get a memory block each time; almost none of those notes proved relevant. `MemoryVerify.ts run` checks memory against its source transcripts without editing it; schedule it nightly.
- The Loop gives each TELOS gap one move. It takes rate targets such as two posts a week and reads an unmeasured dimension as empty. `Loop.ts` runs its hours, weeks and arc speeds, each on a workflow schedule you set. `/sd` compares your whole ideal state with your current one.

## Linux, Windows and your reports

8.761.0 assumed a Mac in dozens of places. Your reports, most with a fix attached, were worked through in four passes.

- Linux. The workflow dispatcher runs as a systemd user service, so scheduled jobs fire (#2460, @jdrolls; PR #2491, @m8ryx). `Secrets.ts` stops calling the macOS keychain binary (#2493, @grp-ops). The macOS-only menu-bar service no longer fails the core install (#2993, @LuisPazzanese).
- Windows. @JuckZ sent the ports in PRs #2572 to #2578. The install guide stops claiming full Windows support, and the work is tracked under the `windows` label.
- Plugins that load. LifeOSHooks and RichFormat now ship with their plugin manifests. In 8.761.0 neither one loaded (#2448, @DolphusCY; #2620, @drpaulobernardy; #2739, @gjaworski86).
- Hooks and workflows. Defining one hook in `settings.user.json` no longer drops every installed hook (#2466, @mj-deving), and every `workflow` command loads again (#2463, @jackmaninov).

## Easier to start: your first hour

A new user used to meet a wall of consent screens, Pulse pages full of someone else's data, and an uninstall that left jobs running.

- One consent, three questions, then your first reply. Setup asks what to call you, what to call your assistant and what you want help with. Everything else waits until the first time you need it. The consent lists the hosts LifeOS contacts, what hooks send to your model login and what runs on a schedule.
- Core by default. A fresh install places the 22 Core skills and the skills they depend on. `lifeos add --list` prints every other skill with its one-line description, and `lifeos add <skill>` places one from the local payload. Upgrades keep every skill you already placed.
- A launcher that shows only what ships. `lifeos` starts in the folder you ran it from and keeps your `ANTHROPIC_API_KEY` unless you choose subscription-only billing. Its help reads the version from your install and lists only the parts you have. `lifeos update` updates LifeOS, and `lifeos update claude` updates Claude Code.
- The installer never steps backward. It now fetches the newest published release and will not put an older one in place of its own; `LIFEOS_VERSION=x.y.z` installs a named one. Under `curl | bash` it asks on your terminal to install bun. On a Mac without the Xcode Command Line Tools the terminal install skips the menu-bar app and says how to add it later; the AI-led setup asks you to install them or leave the app out.
- Pulse starts clean. It ships sample data in place of anyone's personal content, and a page you haven't set up shows the samples with a Sample mark and one action naming the step that makes it yours. A module whose backend isn't installed stays off.
- Background work is opt-in. Front-app polling, the hourly model calls and Helm, the terminal layer, start only when you turn them on.
- Uninstall shows its plan first. `lifeos uninstall` previews, and `--apply` removes every `com.lifeos` job, the setup state, skill backups, the LifeOS hooks in your settings and the shell alias, moving files to a dated folder instead of deleting them. Your `.env` and the installer's settings backups stay.

## Upgrading from 8.761.0

Ask your AI to update LifeOS, or hand it `INSTALL.md`. It asks before it changes anything and backs up each file it replaces.

- The upgrade backs up and removes the `CLAUDE.md` LifeOS shipped. One you wrote stays.
- Your rules file is now `USER/CONFIG/PREFERENCES.md`. An old `OPERATIONAL_PREFERENCES.md` is carried into it when you haven't written the new file yet. Copy § Routing from the template.
- Voice needs an ElevenLabs API key, and `GETTING-STARTED.md` shows how to store it.
- Files LifeOS removed move to a dated `.retired-` folder in your install, where you can look before clearing them out.
- Versions have four numbers, Major.Minor.Feature.Patch. 8.761.0 reads as 8.0.761.0 and upgrades the usual way.

## What it costs to run

From this release's install check, priced on claude-opus-5-5: a fresh install adds 30,060 tokens to every session and 76 tokens to every prompt. The first turn costs about $0.15 and a 20-turn session about $0.28 for LifeOS's own context. This is an estimate: a cl100k token count, since Claude's tokenizer is not public. It leaves out Claude Code's own prompt and the work you bring to each session.

## Security credits

LifeOS has access to your files, shell and accounts, so we publish every privately reported weakness once its fix ships, with the reporter's own write-up and credit. This release closes 15 reports from 11 researchers. Thank you to all of them.

Fixed in this release:

- GHSA-6q53-xxc5-7rhv (high): a text session could run held actions without asking by writing them into a script. Reported by @hjbrandt.
- GHSA-mvr8-hph6-wxhm (high): the permission auto-approver reached `allow` in five places where you should have been asked. Reported by @mj-deving.
- GHSA-9mrq-6fc8-fmc7 (medium): secret-read guards and other permission rules were not rebased for a custom `--config-root` or `CLAUDE_CONFIG_DIR` install. Reported by @jdrolls.
- GHSA-3vv7-x96m-jjhp (medium): outside text passed to `claude --print` could attach local files through `@path` mentions. Reported by @Raazgar.
- GHSA-x6rr-rqqr-fmwr (low): Security Rings gave a Norwegian number and a US number the same handle, so a stranger could be trusted. Reported by @hjbrandt.
- GHSA-7c85-jw54-cgx5 (low): harvested notes reached every prompt as memory, with no mark that a stranger wrote them. Reported by @hjbrandt.
- GHSA-c8vr-g5rg-3g85 (unrated): in the Codex lanes the model's shell could read any user file and see the API key. Reported by @Steffen025.
- GHSA-vh65-rm69-7wgh (unrated): the texting guard did not see a recipient whose email address had a non-ASCII local part. Reported by @drpaulobernardy.
- GHSA-vq2x-mfvv-x24f (unrated): the texting guard did not refuse a write through a dangling symlink into the Relay auth files. Reported by @drpaulobernardy.

Fixed in 8.761.0 or earlier and credited here for the first time:

- GHSA-675w-3cqc-fx66 (high): a cross-site POST from any web page could overwrite hook code and the system prompt through Pulse. The reporter declined credit.
- GHSA-f3j2-2rq6-34g4 (high): stored XSS in the Pulse knowledge-graph tooltip through harvested note titles. Reported by @elhoim.
- GHSA-hm8c-cj5x-pw2q (high): unattended memory proposals could write model-authored text to arbitrary paths. Reported by @elhoim.
- GHSA-4wc5-2wvw-x826 (high): the Bash tool bypassed path-based credential and file protections. Reported by @SalatigaJava.
- GHSA-879g-3vh3-p5vr (unrated): DocCrossRefIntegrity could write model-proposed edits to any file under the LifeOS root. Reported by @0ut5ider.
- GHSA-x4wm-vgp8-r66v (low): SatisfactionCapture treated subagent hand-backs as your own input. Reported by @jppattn-lgtm.

Closes: #2057,#2063,#2072,#2077,#2142,#2154,#2165,#2177,#2178,#2207,#2212,#2221,#2230,#2235,#2244,#2263,#2264,#2275,#2277,#2278,#2279,#2280,#2283,#2284,#2286,#2290,#2291,#2292,#2295,#2296,#2297,#2298,#2299,#2300,#2306,#2307,#2310,#2311,#2312,#2313,#2317,#2318,#2320,#2322,#2325,#2329,#2330,#2344,#2349,#2350,#2351,#2353,#2355,#2356,#2361,#2378,#2379,#2380,#2381,#2383,#2385,#2386,#2387,#2388,#2389,#2390,#2391,#2392,#2393,#2394,#2396,#2397,#2399,#2403,#2405,#2411,#2412,#2413,#2414,#2416,#2417,#2418,#2419,#2420,#2421,#2422,#2423,#2424,#2425,#2426,#2427,#2428,#2429,#2430,#2431,#2432,#2433,#2434,#2435,#2436,#2437,#2439,#2440,#2441,#2442,#2443,#2444,#2445,#2446,#2447,#2448,#2449,#2450,#2451,#2452,#2453,#2454,#2455,#2456,#2457,#2458,#2459,#2460,#2461,#2462,#2463,#2465,#2466,#2467,#2468,#2470,#2471,#2472,#2473,#2474,#2475,#2477,#2478,#2479,#2481,#2482,#2483,#2485,#2487,#2488,#2489,#2490,#2492,#2493,#2494,#2496,#2497,#2498,#2499,#2500,#2501,#2502,#2503,#2504,#2505,#2506,#2507,#2508,#2509,#2510,#2511,#2512,#2513,#2514,#2515,#2516,#2517,#2518,#2519,#2520,#2521,#2522,#2523,#2524,#2525,#2526,#2527,#2528,#2529,#2530,#2531,#2532,#2533,#2534,#2535,#2536,#2537,#2538,#2539,#2540,#2541,#2543,#2544,#2545,#2546,#2547,#2548,#2549,#2550,#2551,#2552,#2553,#2554,#2555,#2556,#2557,#2558,#2559,#2560,#2561,#2562,#2566,#2567,#2568,#2569,#2571,#2581,#2582,#2583,#2584,#2585,#2586,#2587,#2588,#2589,#2590,#2591,#2592,#2593,#2594,#2595,#2596,#2597,#2598,#2599,#2600,#2601,#2602,#2604,#2605,#2606,#2607,#2608,#2609,#2610,#2612,#2613,#2614,#2615,#2616,#2617,#2618,#2619,#2620,#2621,#2622,#2623,#2624,#2625,#2626,#2627,#2628,#2629,#2630,#2631,#2632,#2633,#2634,#2635,#2636,#2637,#2638,#2639,#2640,#2641,#2642,#2645,#2646,#2647,#2649,#2650,#2652,#2653,#2654,#2655,#2656,#2657,#2658,#2659,#2660,#2661,#2662,#2663,#2665,#2666,#2667,#2668,#2669,#2671,#2672,#2673,#2674,#2675,#2676,#2677,#2681,#2682,#2683,#2684,#2685,#2686,#2689,#2692,#2693,#2694,#2695,#2696,#2697,#2698,#2699,#2700,#2701,#2702,#2703,#2704,#2705,#2706,#2707,#2708,#2709,#2710,#2711,#2712,#2713,#2714,#2715,#2716,#2717,#2718,#2719,#2720,#2721,#2722,#2723,#2724,#2725,#2726,#2727,#2729,#2731,#2732,#2734,#2735,#2736,#2737,#2739,#2740,#2741,#2742,#2743,#2744,#2746,#2747,#2748,#2749,#2750,#2751,#2752,#2753,#2754,#2755,#2756,#2757,#2758,#2759,#2760,#2761,#2762,#2763,#2764,#2765,#2766,#2767,#2768,#2769,#2770,#2771,#2772,#2773,#2774,#2775,#2776,#2777,#2778,#2779,#2780,#2781,#2782,#2784,#2785,#2786,#2787,#2788,#2789,#2791,#2792,#2793,#2795,#2796,#2797,#2798,#2805,#2806,#2807,#2808,#2809,#2810,#2811,#2812,#2813,#2814,#2817,#2818,#2819,#2820,#2821,#2822,#2823,#2824,#2825,#2826,#2827,#2828,#2829,#2830,#2831,#2832,#2835,#2837,#2838,#2839,#2840,#2841,#2842,#2843,#2844,#2845,#2846,#2847,#2848,#2849,#2850,#2851,#2852,#2853,#2854,#2855,#2856,#2857,#2858,#2861,#2862,#2863,#2864,#2865,#2866,#2867,#2868,#2869,#2871,#2872,#2873,#2874,#2875,#2876,#2877,#2878,#2879,#2880,#2881,#2882,#2883,#2884,#2886,#2887,#2888,#2889,#2890,#2891,#2892,#2893,#2894,#2895,#2896,#2897,#2899,#2900,#2901,#2902,#2903,#2904,#2905,#2906,#2907,#2908,#2909,#2910,#2911,#2912,#2913,#2914,#2915,#2916,#2917,#2918,#2919,#2920,#2921,#2922,#2923,#2924,#2925,#2926,#2927,#2928,#2929,#2930,#2932,#2933,#2934,#2935,#2936,#2937,#2938,#2939,#2940,#2941,#2942,#2943,#2944,#2945,#2946,#2947,#2948,#2949,#2950,#2951,#2952,#2953,#2955,#2956,#2957,#2958,#2959,#2960,#2961,#2962,#2963,#2964,#2965,#2966,#2967,#2968,#2969,#2970,#2971,#2972,#2974,#2975,#2976,#2978,#2979,#2980,#2981,#2982,#2983,#2984,#2985,#2986,#2987,#2988,#2989,#2990,#2991,#2992,#2993,#2995,#2996,#2997,#2998,#2999,#3000,#3001,#3002,#3003,#3004,#3005,#3006,#3007,#3008,#3009,#3010,#3011,#3012,#3013,#3014,#3015,#3016,#3017,#3018,#3019,#3020,#3021,#3022,#3023,#3024,#3025,#3026,#3027,#3028,#3029,#3030,#3031,#3032,#3033,#3034,#3035,#3036,#3037,#3039,#3040,#3041,#3042,#3043,#3044,#3045,#3046,#3047,#3048,#3049,#3050,#3051,#3053,#3054,#3055,#3056,#3058,#3059,#3060,#3061,#3062,#3063,#3064,#3065,#3066,#3067,#3068,#3069,#3070,#3071,#3072,#3073,#3074,#3075,#3079,#3080,#3117,#3118,#3119,#3120,#3121,#3122,#3123,#3124,#3125,#3131,#3132,#3133,#3134,#3136,#3137,#3138,#3140,#3141,#3142,#3143,#3145,#3146,#3147
