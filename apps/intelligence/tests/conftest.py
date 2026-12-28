import os

os.environ["INTELLIGENCE_SERVICE_TOKEN"] = "test-token-0123456789"
os.environ.pop("ANTHROPIC_API_KEY", None)
