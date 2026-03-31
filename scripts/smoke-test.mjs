const baseUrl = process.env.BASE_URL || "http://127.0.0.1:2333";

async function main() {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer local-test",
    },
    body: JSON.stringify({
      model: "llama3.1-8B",
      messages: [
        { role: "user", content: "美国有多少人？" },
      ],
    }),
  });

  const text = await response.text();
  console.log(`status=${response.status}`);
  console.log(text);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
