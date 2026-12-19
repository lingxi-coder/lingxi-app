FROM python:3.13-slim-bookworm
WORKDIR /qa
COPY probe.py qa-ca.pem /qa/
USER 10001:10001
ENTRYPOINT ["python3", "/qa/probe.py"]
