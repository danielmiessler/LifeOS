# Synthetic Interceptor plan for the example.com help page.
# Generated at 2031-03-04T10:00:00.000Z

interceptor tab new "https://example.com/"
interceptor wait-stable
interceptor click "link:Learn more"
interceptor wait-stable
interceptor wait-stable
interceptor navigate "https://example.com/help"
# focus-switch to an unrelated synthetic tab (https://other.example/)
interceptor wait-stable --tab 2000
# autonomous fetch POST /example/telemetry (simulated)
interceptor wait-stable --tab 2000