import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { currentSummary } from "./healthAge";

export function useHealthSummary() {
  const q = useQuery({
    queryKey: ["data-health"],
    queryFn: () => api.getDataHealth({}),
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: 1,
  });
  const [,tick] = useState(0);
  useEffect(() => {
    const check = () => { if (!document.hidden) tick(v => v + 1); };
    const timer = window.setInterval(check, 15_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  const data = currentSummary(q.data, q.isError, Math.floor(Date.now()/1000));
  return {data, isPending:q.isPending, refetch:q.refetch};
}
