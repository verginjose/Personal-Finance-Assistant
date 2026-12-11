def read_object(client, bucket, object_name):
    """Read and release a MinIO HTTP response in the download worker."""
    response = client.get_object(bucket, object_name)
    try:
        return response.read()
    finally:
        try:
            response.close()
        finally:
            response.release_conn()
